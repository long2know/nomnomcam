"""Verify and sanitize the disposable, stopped release-gate SQLite restore."""

import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

DAY_MS = 86_400_000
ACCOUNT_ROWS = {
    "accounts": "id", "auth_sessions": "account_id", "diary_meals": "owner_id",
    "diary_drafts": "owner_id", "diary_confirmations": "owner_id", "diary_confirmation_receipts": "owner_id",
}


class GateError(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise GateError(reason)


@contextmanager
def inspect_copy(base, run):
    # Inspect the complete cold SQLite state without writing sidecars into the bind.
    with tempfile.TemporaryDirectory(prefix="inspect-", dir=run) as staging:
        db = Path(staging) / "nomnomcam.db"
        shutil.copyfile(base / "data" / db.name, db)
        wal = base / "data/nomnomcam.db-wal"
        if wal.exists():
            shutil.copyfile(wal, db.with_name(wal.name))
        with closing(sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True)) as connection:
            yield connection


def integrity(connection):
    require(connection.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "SQLite integrity check failed")
    require(connection.execute("PRAGMA foreign_key_check").fetchone() is None, "Restored SQLite has invalid foreign keys")


def migrations(connection):
    result = {
        kind: [row[0] for row in connection.execute(f"SELECT MigrationId FROM __{kind}_migrations ORDER BY MigrationId")]
        for kind in ("identity", "diary")
    }
    require(all(result.values()), "Missing applied identity or diary migrations")
    return result


def key_fingerprints(base):
    lookup = base / "data/identity.lookup.v1"
    require(lookup.is_file() and not lookup.is_symlink() and lookup.stat().st_size > 0, "Missing protected identity lookup key")
    keys = sorted((base / "data/keys").glob("key-*.xml"))
    require(keys and all(key.is_file() and not key.is_symlink() for key in keys), "Missing private Data Protection keyring")
    return {str(key.relative_to(base)): hashlib.sha256(key.read_bytes()).hexdigest()
            for key in [lookup, *keys]}


def describe(connection, base):
    integrity(connection)
    return {
        "migrations": migrations(connection),
        "keys": key_fingerprints(base),
        "meals": [list(row) for row in connection.execute("SELECT owner_id, id FROM diary_meals ORDER BY owner_id, id")],
        "accounts": [row[0] for row in connection.execute("SELECT id FROM accounts ORDER BY id")],
        "sessions": [row[0] for row in connection.execute("SELECT account_id FROM auth_sessions ORDER BY account_id")],
    }


def fresh_ledger(path, oldest, now):
    require(0 < path.stat().st_size <= 1_048_576, "Invalid deletion ledger size")
    ledger = json.loads(path.read_bytes())
    sent = ledger["exportedAtUnixMs"]
    require(type(ledger["version"]) is int and ledger["version"] == 1 and
            type(sent) is int and oldest <= sent <= now and now - sent < DAY_MS,
            "Deletion ledger export does not meet the freshness and backup cutoff")
    rows = ledger["deletions"]
    require(len(rows) == 1, "The latest source ledger must contain exactly the post-backup deletion")
    identifier = rows[0]["accountId"]
    deleted = rows[0]["deletedAtUnixMs"]
    try:
        canonical_id = uuid.UUID(identifier)
    except (ValueError, TypeError, AttributeError):
        canonical_id = None
    require(canonical_id and canonical_id.int > 0 and str(canonical_id) == identifier and
            type(deleted) is int and oldest < deleted <= sent, "The deletion entry is not valid for this snapshot")
    return identifier, deleted


def main(mode, base, run, manifest, image):
    metadata = run / "backup.json"
    now = time.time_ns() // 1_000_000
    identity = {"manifest": manifest, "imageId": image}
    if mode == "snapshot":
        with inspect_copy(base, run) as connection:
            state = describe(connection, base)
            require(len(state["accounts"]) == 2 and state["accounts"] == state["sessions"] ==
                    [row[0] for row in state["meals"]], "Snapshot must have two distinct owners with sessions and confirmed meals")
            require(connection.execute("SELECT 1 FROM account_deletions").fetchone() is None,
                    "The snapshot must predate the account deletion")
        with metadata.open("x") as file:
            json.dump({**identity, "capturedAt": now, "state": state}, file)
        return

    snapshot = json.loads(metadata.read_bytes())
    require(all(snapshot.get(key) == value for key, value in identity.items()), "Snapshot does not match the candidate")
    identifier, deleted = fresh_ledger(run / "deletions.json", snapshot["capturedAt"], now)
    state = snapshot["state"]
    require(identifier in state["accounts"], "Ledger must name the account actually present in the cold snapshot")
    if mode == "before-replay":
        with inspect_copy(base, run) as connection:
            require(state == describe(connection, base), "Restored snapshot did not preserve the schema, keys, owners and meals")
        return
    require(mode == "after-replay", "Unknown storage check phase")

    # The source and restored app are both stopped. Do not revive signed-out sessions or old challenges.
    db = base / "data/nomnomcam.db"
    with closing(sqlite3.connect(f"{db.as_uri()}?mode=rw", uri=True)) as connection:
        connection.execute("PRAGMA foreign_keys = ON")
        restored = describe(connection, base)
        require(restored["keys"] == state["keys"] and restored["migrations"] == state["migrations"],
                "Replay changed the keyring or schema")
        require(restored["accounts"] == [owner for owner in state["accounts"] if owner != identifier] and
                restored["meals"] == [row for row in state["meals"] if row[0] != identifier],
                "Replay did not retain only the surviving account and confirmed meal")
        for table, owner in ACCOUNT_ROWS.items():
            require(connection.execute(f"SELECT 1 FROM {table} WHERE {owner} = ?", (identifier,)).fetchone() is None,
                    f"Replay left a deleted account row in {table}")
        require(connection.execute("SELECT account_id, deleted_at_unix_ms FROM account_deletions").fetchall() ==
                [(identifier, deleted)], "Replay must persist the matching deletion tombstone")
        with connection:
            connection.execute("DELETE FROM auth_challenges")
            connection.execute("DELETE FROM auth_sessions")
            integrity(connection)
    data_owner = db.parent.stat()
    for path in [db, db.with_name(db.name + "-wal"), db.with_name(db.name + "-shm")]:
        if path.exists():
            require(path.is_file() and not path.is_symlink(), "Restored database or sidecar is not a regular file")
            os.chown(path, data_owner.st_uid, data_owner.st_gid)
            path.chmod(0o600)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        phase, bind, scratch, qualified_manifest, candidate = sys.argv[1:]
        main(phase, Path(bind), Path(scratch), qualified_manifest, candidate)
    except GateError as error:
        sys.exit(f"Private restore storage validation failed: {error}")
    except (OSError, sqlite3.Error, TypeError, KeyError, ValueError):
        sys.exit("Private restore storage validation failed (details not emitted).")
    print(f"Private restore storage {phase}: passed")
