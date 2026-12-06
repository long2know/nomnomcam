# NomNomCam production operations

## Release and pull

Use the [GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
image `ghcr.io/long2know/nomnomcam` for Linux amd64. Use the **full manifest
digest** from the successful release workflow summary, not the Docker image
ID or a tag. Use the Compose files from that approved release's source.

Release only after W5 and W6 are accepted and integrated. The workflow accepts
stable `vMAJOR.MINOR.PATCH` tags (first planned tag: `v0.1.0`) only at the
verified tip of `main`. GitHub reports `main` as not protected; the workflow
checks the tag, checkout, remote-tracking ref and GitHub's current `main` tip
itself. Pull requests targeting `dev` or `main` run the same image qualification
on the PR merge commit without package access or an OCI upload. The trusted tag
run builds one image, loads that OCI artifact into Docker for testing, and hands
the exact tested OCI layout to a separate publishing job.
Publication uses the job's ephemeral `GITHUB_TOKEN`. It creates only the release
tag and `sha-<full commit>`, with no `latest` or visibility change, and verifies
both resolve to the tested manifest. Existing different bytes under either tag
block both writes. A tag already pointing at the tested bytes is left alone.
If publication needs a retry, rerun the failed publishing job with its original
tested artifact, not a rebuild against an existing tag. Do not move release tags.
The workflow serializes its own publishes; GHCR tags are pointers, not a
registry-side lock. Do not let independent writers bypass the release workflow.

The summary distinguishes an authenticated pull from a credential-free pull.
The first GHCR publication defaults to private. If the deployment host's
anonymous pull is denied, use `docker login ghcr.io --username YOUR_GITHUB_LOGIN`
as the **same operator who will pull**. At the password prompt use a classic
PAT with only `read:packages` (and package access/SSO if required). Never use
that token for publishing or put it in Compose, source, the app's secrets,
or a backup. Use the host's normal Docker credential store.

## Provision the independent mount

Use a local rootful Linux Docker Engine with recent Compose v2+, Bash, OpenSSL,
and Python 3 for preflight. Run the host filesystem steps with an operator
account that can provision and read the private binds and can use this Docker
daemon. Use local disk with SQLite locking (encrypted at rest); **no NFS,
shared database, host networking, or second writer**. Only this NomNomCam
installation owns `${DOCKER_DATA}/nomnomcam`. The host proxy and Docker
daemon are part of the trust boundary.

These are example shell settings, not live files. Start in the release checkout.
If persisting non-secret settings, keep them in an access-controlled location
outside it. Keep the approved `sha256:` prefix and all 64 lowercase hex digits.

```bash
set -euo pipefail
export DOCKER_DATA=/PATH/TO/PRIVATE_LOCAL_STORAGE
export NOMNOMCAM_IMAGE_DIGEST='sha256:REPLACE_WITH_APPROVED_MANIFEST_DIGEST'
export BASE_URL=/nomnomcam
export NOMNOMCAM_SMTP_HOST=relay.example.invalid
export NOMNOMCAM_SMTP_FROM=diary@example.invalid
export NOMNOMCAM_SMTP_PORT=587
export NOMNOMCAM_PORT=8920
compose=(docker compose --env-file /dev/null -p nomnomcam -f compose.production.yaml)
base="$DOCKER_DATA/nomnomcam"
```

The stock GHCR `v0.1.0` image is built for `/nomnomcam`. The production
Compose sample defaults `BASE_URL` to that path; changing the runtime value
does not rewrite the image's exported assets. For an alternate mount, use a
custom image built for the same `BASE_URL`, select its approved full digest,
and configure the TLS proxy for that exact mount. `compose.yaml` passes
`BASE_URL` at build and runtime for a local source build, for example
`BASE_URL=/preview/diary docker compose --env-file .env.example up --build --wait`.
The app refuses to start if the runtime path and image export disagree.

For a **fresh** installation only, provision the private mounts before using
Compose. The app runs as `1654:1654` and requires both `/data` and `/data/keys`
to be mode `0700` on a filesystem that supports Unix modes and ownership.
Docker will not create the bind sources.
On an existing installation or restore, never generate a replacement identity
key for the existing database.

```bash
install -d -m 0700 "$base" "$base/secrets"
install -d -o 1654 -g 1654 -m 0700 "$base/data" "$base/data/keys"
(umask 077; set -o noclobber; openssl rand -base64 32 > "$base/secrets/identity.key")
chown 1654:1654 "$base/secrets/identity.key"
chmod 0400 "$base/secrets/identity.key"
```

`identity.key` is the base64-encoded random 32-byte lookup protection key for
this database. It is mounted read-only and specified by
`NomNomCam__Identity__KeyFile`. Copy it only to a sealed backup or approved
recovery vault. Losing it breaks email lookups and established sessions.

- **Trusted relay without credentials:** use `compose.production.yaml` alone.
  The relay must allow only its intended sources/sender and support STARTTLS
  with a certificate trusted by the image. No username/password file is mounted.
- **Authenticated SMTP:** append `-f deploy/compose.production.smtp.yaml` to
  the `compose` array and set `NOMNOMCAM_SMTP_USERNAME`. Provision
  `$base/secrets/smtp.password` from the operator's secret store, containing just
  the password, with `1654:1654` ownership and `0400` or `0600` mode.
  `NomNomCam__Identity__Smtp__PasswordFile` refers to its read-only bind. The
  SMTP password can be recovered or rotated at the relay independently of
  the database/identity key; do not put it in the application backup.

The relay must advertise STARTTLS on the configured port (not implicit TLS
on port 465). Core health does not depend on relay delivery or model services;
verify real delivery separately. No `AllowLoopbackHttp`, development Mailpit
overlay, provider host, or model port belongs in the base production mount.
Use the independent manual deployment unless deliberately qualifying one
of the [optional local inference overlays](#optional-local-inference).

### Upgrade an existing 1A-only named volume

The production file still requires the separate bind above. If upgrading an
existing **1A NomNomCam** `nomnomcam-data` named volume for development,
stop every writer and take a cold, encrypted copy of the complete legacy
volume and its matching identity key before changing permissions or running
migrations. This is a rollback copy for compatible 1A code, not a qualified
production restore. On the local Docker host, an authorized operator can
normalize just the directory modes and owners before starting the new image:

```bash
set -euo pipefail
legacy_data="$(docker volume inspect --format '{{if and (eq .Driver "local") (not .Options)}}{{.Mountpoint}}{{end}}' nomnomcam-data)"
[[ "$legacy_data" == /* && -f "$legacy_data/nomnomcam.db" && ! -L "$legacy_data" && ! -L "$legacy_data/keys" ]]
install -d -m 0700 -o 1654 -g 1654 -- "$legacy_data/keys"
chown -- 1654:1654 "$legacy_data" "$legacy_data/keys"
chmod -- 0700 "$legacy_data" "$legacy_data/keys"
for dir in "$legacy_data" "$legacy_data/keys"; do
  test "$(stat -c '%u:%g:%a' -- "$dir")" = 1654:1654:700
done
```

Keep any existing keyring, database and identity key. Verify existing files
remain accessible to the app UID; do not apply `chmod` recursively. If the
filesystem cannot report the required ownership and mode, move the data to
suitable private local storage rather than weakening the checks.

## TLS proxy and startup

[Example Nginx server](../deploy/nomnomcam.nginx.conf.example) assumes HTTPS
terminates on this host and proxies to `127.0.0.1:8920`. Replace the placeholder
hostname, strict host allowlist, and certificate paths, and use the listener
port from Compose. Do not expose port `8080` or the loopback published port at
the firewall, via IPv6, or via a second proxy route. No additional Compose
network or DevBox host networking is required. If the host's TLS proxy is
shared, apply these route and header rules only for the approved host and
mount. Use recent Docker (28+ for loopback publish isolation).

- For the stock image, match exactly `/nomnomcam` and `/nomnomcam/…`, not
  adjacent prefixes. Preserve the URI and query as received, with `/nomnomcam`
  **once**. Never rewrite a
  missing asset or API response into the SPA. The app handles refreshes of
  known routes and distinguishes asset 404s from API problem responses.
- Reject unapproved `Host` at the proxy, then pass the original allowlisted
  `Host` (including port if applicable) and the original `Origin` unchanged.
  Do not rewrite `Origin` to match `Host`. Remove incoming forwarding headers,
  then set one `X-Forwarded-Proto: https` and one `X-Forwarded-For` with the
  observed client address. Never append a client-supplied forwarding chain
  or use a client-supplied real-IP header. No forwarded host or prefix is trusted.
- Set `NOMNOMCAM_PROXY_IP` to the **immediate TCP peer seen by Kestrel**, which
  Compose maps to the single `NomNomCam__TrustedProxies__0`. This is often the
  project's IPv4 bridge gateway for a host-local listener, not `127.0.0.1`
  or a browser IP. On initial setup, use the example discovery procedure below.
  If TLS bootstrap does not enable sign-in, confirm the actual backend peer
  for the host's Docker forwarding mode. Use only a unicast literal (no CIDRs,
  wildcards, or extra array entries). Restrict who can reach the trusted hop;
  other processes with access to the same loopback listener must be trusted.

On the first install, if the default bridge does not exist yet, create stopped
containers to discover its gateway. `192.0.2.1` is a discovery placeholder:
**never start the service with that placeholder**.

```bash
export NOMNOMCAM_PROXY_IP=192.0.2.1
"${compose[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
"${compose[@]}" pull
"${compose[@]}" create --no-build --pull never
docker network inspect --format '{{range .IPAM.Config}}{{println .Gateway}}{{end}}' nomnomcam_default
```

Export the one intended peer into `NOMNOMCAM_PROXY_IP`, then run:

```bash
"${compose[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
"${compose[@]}" pull
"${compose[@]}" up --no-build --pull never --wait --wait-timeout 90
curl --fail --silent --show-error http://127.0.0.1:8920/nomnomcam/health/live
curl --fail --silent --show-error http://127.0.0.1:8920/nomnomcam/health/ready
```

Preflight checks the rendered digest format, proxy, SMTP settings, paths and
host ownership/key format without contacting Docker Engine or a relay; it
does not decide which digest was approved. If any check fails, do not start.
Verify both core health routes also pass through HTTPS. Reload a known
deep link, check sign-in availability and delivery, confirm cookies are
`Secure`, `HttpOnly`, and scoped under `/nomnomcam/api`, and verify auth
responses aren't cached. Do not log request bodies, raw cookies, or mail codes.
Leave inference off for the independent core check.

## Optional local inference

Choose **one** option below. Both extend the production `compose` array
(including its SMTP overlay, if used) and keep the approved GHCR app digest,
private bind, and default network. Neither builds the app, publishes a model
port, or enables cloud inference or automatic model downloads. Start with
inference disabled. Before enabling for users, run the
[known-image smoke](inference-w4.md#known-image-smoke) on a disposable install
of the same app digest and approved model settings. Use a separate data
root, loopback port and test inbox. Run the enabled `up` command below only
with that test project's Compose array while qualifying. Check both route
statuses, a synthetic photo, a single-row chat correction, and no unconfirmed
writes. Stop the test install before enabling the serving app.
Do not use the holdout or any real account or photo for this smoke. If it
fails, leave the serving app disabled. For photos, size proxy limits for
the app's 10 MiB upload cap plus multipart framing and its 120-second photo
budget; do not make those limits unbounded.

### Dedicated pinned Ollama

Layer [compose.ollama.yaml](../compose.ollama.yaml) over production, not over
the source-building development Compose. Its daemon has a pinned image,
an internal-only inference bridge, and a separate model volume. For the
checked-in default model, start with these settings:

```bash
export NOMNOMCAM_LOCAL_AI_ENABLED=false
export NOMNOMCAM_OLLAMA_MODEL=qwen3-vl:2b-instruct
export NOMNOMCAM_OLLAMA_DIGEST=sha256:afc393e3572c07db0bc84aa460d928a16c75f3fbb9ca9e0dccc4fbd2dafb573e
dedicated=("${compose[@]}" -f compose.ollama.yaml --profile local-ai)
"${dedicated[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
"${dedicated[@]}" pull ollama
"${dedicated[@]}" stop ollama
"${dedicated[@]}" create --no-build --pull never ollama
ollama_image="$("${dedicated[@]}" config --format json |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["ollama"]["image"])')"
docker run --rm --pull never \
  -e OLLAMA_HOST=127.0.0.1:11434 -e OLLAMA_NO_CLOUD=1 \
  --mount type=volume,source=nomnomcam-ollama-models,target=/root/.ollama \
  --entrypoint /bin/sh "$ollama_image" \
  -ec 'ollama serve & server=$!; trap "kill $server" EXIT
       for try in 1 2 3 4 5; do ollama list >/dev/null 2>&1 && break; sleep 1; done
       ollama pull "$1"
       ollama show "$1"' -- "$NOMNOMCAM_OLLAMA_MODEL"
```

Only the one-off installer needs registry egress. It binds its own loopback
and publishes nothing. Keep the dedicated daemon stopped while seeding so
there is one writer to the model volume. If qualifying this model in a
separate project on the same host, do not run two daemons against the same
model volume. Check the full installed digest during the synthetic smoke
(not just the abbreviated `ollama list` ID). Once the known-image check
passes and the approved app image has been pulled by digest, enable:

```bash
NOMNOMCAM_LOCAL_AI_ENABLED=true "${dedicated[@]}" up --no-build --pull never --wait --wait-timeout 90
```

### Existing DevBox daemon on a named private bridge

Use the [DevBox overlay](../deploy/compose.production.devbox-ollama.yaml)
**instead** of the dedicated profile. The desktop's loopback relay is not
the Ollama daemon or a reachable app endpoint. Inside the app, the endpoint
is `http://desktop-ollama:11434`, where `desktop-ollama` is the network
alias of the **actual daemon container** on the explicitly named bridge.
Both containers must be on the same Docker Engine. Do not use loopback,
host networking, the desktop relay, or a host-published `11434`.

Choose the private bridge by name, and verify that it is an internal bridge
with no unrelated members. Do not change either container's original
networks. Attach only the actual daemon and one NomNomCam app at a time,
including during qualification. Require the existing daemon to listen on the
bridge with `OLLAMA_NO_CLOUD=1`, no payload logging, no host port mapping
for `11434`, and the approved local model already installed. No relay or
daemon settings changes are part of this example.

```bash
export DEVBOX_OLLAMA_BRIDGE='REPLACE_WITH_APPROVED_PRIVATE_BRIDGE_NAME'
export DEVBOX_OLLAMA_CONTAINER='REPLACE_WITH_ACTUAL_DAEMON_CONTAINER'
export NOMNOMCAM_LOCAL_AI_ENABLED=false
export NOMNOMCAM_OLLAMA_MODEL='REPLACE_WITH_APPROVED_LOCAL_TAG'
export NOMNOMCAM_OLLAMA_DIGEST='sha256:REPLACE_WITH_FULL_APPROVED_MODEL_DIGEST'
# For a deliberately new bridge only:
# docker network create --driver bridge --internal "$DEVBOX_OLLAMA_BRIDGE"
docker network inspect --format '{{.Name}} driver={{.Driver}} internal={{.Internal}} {{range .Containers}}{{println .Name}}{{end}}' "$DEVBOX_OLLAMA_BRIDGE"
# If not already attached with this alias, attach the actual daemon once:
docker network connect --alias desktop-ollama "$DEVBOX_OLLAMA_BRIDGE" "$DEVBOX_OLLAMA_CONTAINER"
docker exec "$DEVBOX_OLLAMA_CONTAINER" ollama show "$NOMNOMCAM_OLLAMA_MODEL"
shared=("${compose[@]}" -f deploy/compose.production.devbox-ollama.yaml)
"${shared[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
```

Compose adds the app to the external bridge while keeping its `default`
network for the proxy and relay. It neither creates the bridge nor manages
or pulls the daemon. If the daemon is already attached, verify its alias
instead of reconnecting other networks. Verify the approved full digest
and finish the disposable known-image check before enabling the serving app:

```bash
NOMNOMCAM_LOCAL_AI_ENABLED=true "${shared[@]}" up --no-build --pull never --wait --wait-timeout 90
```

For either option, confirm both route statuses after deployment. To return to
manual-only mode, start `nomnomcam` with the original `compose` array (no AI
overlay), and stop the optional dedicated daemon if you started it. Leave the
existing DevBox daemon, its networks, and the desktop relay alone.

## Cold backup, deletion ledger, and restore

Use Bash, SQLite CLI, GNU tar, and `age` for these Linux examples. Use a
dedicated encrypted backup destination, plus a vault-held installation-specific
`age` passphrase and an opaque `INSTANCE_ID` recorded in the recovery catalog
(not an account ID). Keep backups encrypted and out of logs and CI artifacts.
Expire and remove snapshots, copies and old volumes under a **30-day maximum**
retention, including offsite copies. Maintain a separate, access-controlled
catalog of their source installation and capture times. A backup includes the
SQLite DB and any WAL/sidecars, any application files in `/data`, the matching
Data Protection `/data/keys`, and the exact `secrets/identity.key`. Preserve
`0700` and `1654:1654` on both data directories and protect the key XML
at rest. Store the manifest digest,
version, source revision, and applied identity/diary migration IDs with it.
Do not include the SMTP password or registry credentials.

### Snapshot before a migration

Remove the source from ingress and freeze writes before stopping the app; do
not let a second container, job or SQLite tool write to the source during
backup. Wait for `stop` to complete. Never tar/copy a live SQLite database.
If online backup is necessary, use SQLite's online backup API (or `.backup`),
and coordinate the DB snapshot with key and other file snapshots; copying
the primary `.db` from a running WAL database is not an online backup.

Set `BACKUP_DIRECTORY` to the private encrypted backup location and
`INSTANCE_ID` to the recorded value. This inspects a private, disposable copy
of SQLite so host SQLite cannot create sidecars as the wrong user on the bind.
Keep the snapshot stopped until the archive and deletion export both succeed:

```bash
"${compose[@]}" stop -t 30 nomnomcam
for dir in "$base/data" "$base/data/keys"; do
  [[ -d "$dir" && ! -L "$dir" ]]
  test "$(stat -c '%u:%g:%a' -- "$dir")" = 1654:1654:700
done
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
image="ghcr.io/long2know/nomnomcam@$NOMNOMCAM_IMAGE_DIGEST"
snapshot="$BACKUP_DIRECTORY/$INSTANCE_ID-$stamp.tar.age"
(
  umask 077
  work="$BACKUP_DIRECTORY/.inspect-$INSTANCE_ID-$stamp"
  mkdir "$work"
  trap 'rm -rf -- "$work"' EXIT
  cp -- "$base/data/nomnomcam.db" "$work/"
  if [[ -f "$base/data/nomnomcam.db-wal" ]]; then
    cp -- "$base/data/nomnomcam.db-wal" "$work/"
  fi
  db="$work/nomnomcam.db"
  test "$(sqlite3 -batch -readonly "$db" 'PRAGMA integrity_check;')" = ok
  {
    printf 'installation=%s\ncapturedUtc=%s\nimage=%s\n' "$INSTANCE_ID" "$(date -u +%FT%TZ)" "$image"
    docker image inspect --format 'version={{index .Config.Labels "org.opencontainers.image.version"}}' "$image"
    docker image inspect --format 'revision={{index .Config.Labels "org.opencontainers.image.revision"}}' "$image"
    sqlite3 -batch -readonly "$db" "SELECT 'identityMigration=' || MigrationId FROM __identity_migrations ORDER BY MigrationId;"
    sqlite3 -batch -readonly "$db" "SELECT 'diaryMigration=' || MigrationId FROM __diary_migrations ORDER BY MigrationId;"
  } > "$work/backup-info"
  tar -cf - -C "$work" backup-info -C "$base" data secrets/identity.key |
    age -p -o "$snapshot.partial"
  mv -- "$snapshot.partial" "$snapshot"
)
```

Hold the **newest complete source deletion ledger** separately from the
snapshot. Export first from the current source, not from the old snapshot,
when writes are frozen and the serving process is stopped:

```bash
ledger="$BACKUP_DIRECTORY/$INSTANCE_ID-deletions-$(date -u +%Y%m%dT%H%M%SZ).json.age"
(
  umask 077
  "${compose[@]}" run --rm --no-deps -T --pull never nomnomcam --export-deletions |
    age -p -o "$ledger.partial"
  mv -- "$ledger.partial" "$ledger"
)
```

This calls `dotnet NomNomCam.Api.dll --export-deletions` in the same image;
stdout is a versioned JSON ledger of opaque account IDs and timestamps. Do
not display, hand-edit, merge by hand, or attach it to tickets. Export again
under the final write freeze **before** switching to any older snapshot:
an earlier export can miss later deletions. The format is bounded to 31 days
of deletions, 10,000 rows, and 1 MiB. Replay requires an export no more than
24 hours old. A snapshot from before deletion logging is only usable if the
complete deletion history since that snapshot can be proven; an export
cannot recover deletions that were never logged. An encrypted offsite ledger
is useful only if it can be authenticated and shown to cover the complete
source through its final writes. If the source is lost and completeness,
provenance, or freshness cannot be established, **do not reopen from that
old snapshot**. Discard failed `.partial` files; they are not backups.

### Restore to a new bind, not in place

1. Keep ingress closed and the source stopped. Record the frozen source's
   latest deletion ledger as above and keep the original bind intact for
   recovery. Choose an approved *compatible* image that supports offline
   replay and the snapshot's schema. Never run old code over the only copy
   of a database migrated beyond its supported schema. To roll back across
   an incompatible migration, restore a verified pre-migration snapshot
   into a fresh bind and replay newer deletions with a compatible image.
2. Decrypt the trusted archive into a **new empty and private** local root.
   As a privileged operator, preserve numeric ownership and modes.
   Preflight before replay verifies the restored `/data` and `/data/keys`
   are still `1654:1654` and `0700`:

   ```bash
   restore_root=/PATH/TO/NEW_EMPTY_PRIVATE_ROOT
   mkdir -m 0700 "$restore_root/nomnomcam"
   mkdir -m 0700 "$restore_root/nomnomcam/secrets"
   age -d "$snapshot" | tar -xpf - --numeric-owner --same-owner -C "$restore_root/nomnomcam"
   info="$restore_root/nomnomcam/backup-info"
   grep -Fx -- "installation=$INSTANCE_ID" "$info"
   captured="$(sed -n 's/^capturedUtc=//p' "$info")"
   [[ "$captured" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
   captured_seconds="$(date -u -d "$captured" +%s)"
   now="$(date -u +%s)"
   ((captured_seconds <= now && now - captured_seconds <= 30 * 24 * 60 * 60))
   ```

   Check the authenticated metadata's image/version/revision and migration
   IDs against the approved release and recovery catalog. Check the ledger's
   installation, final write cutoff and freshness as well. Bare SQLite and
   the replay tool cannot prove backup origin, time or ledger completeness.
   Do not proceed on any uncertainty or mismatch. Keep staged/failed
   restorations private; do not reuse a partial extraction or replay.
3. Keep the same identity key and DP keys. Set `DOCKER_DATA` to the new root
   and `NOMNOMCAM_IMAGE_DIGEST` to the chosen compatible image. If using the
   authenticated relay, provision its password under the **new** root before
   preflight. Replay with **no app or traffic running**:

   ```bash
   export DOCKER_DATA="$restore_root"
   export NOMNOMCAM_IMAGE_DIGEST='sha256:REPLACE_WITH_APPROVED_COMPATIBLE_DIGEST'
   "${compose[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
   "${compose[@]}" pull
   age -d "$ledger" |
     "${compose[@]}" run --rm --no-deps -T --pull never nomnomcam --reapply-deletions
   ```

   This feeds the JSON to `dotnet NomNomCam.Api.dll --reapply-deletions` on
   stdin. Do not start on decryption, replay, or schema failure. The ledger
   prevents deleted **accounts** from returning; it does not replay newer
   meal edits or other subsequent writes.
4. With the bind still offline, discard restored login sessions and in-flight
   codes so already signed-out sessions cannot come back with the snapshot.
   On the supported identity schema, run this only on the fresh restore:

   ```bash
   db="$DOCKER_DATA/nomnomcam/data/nomnomcam.db"
   sqlite3 -batch -bail "$db" \
     'PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; DELETE FROM auth_sessions; DELETE FROM auth_challenges; COMMIT;'
   test "$(sqlite3 -batch -readonly "$db" 'PRAGMA integrity_check;')" = ok
   test -z "$(sqlite3 -batch -readonly "$db" 'PRAGMA foreign_key_check;')"
   for file in "$db" "$db-wal" "$db-shm"; do
     if [[ -e "$file" ]]; then
       chown 1654:1654 "$file"
       chmod 0600 "$file"
     fi
   done
   ```

5. Start with `up --no-build --pull never --wait` against the fresh bind.
   Before restoring public access, try real test mail/login over the TLS
   proxy and open a known pre-backup confirmed meal. Verify owner isolation,
   expected totals, direct refresh, and that a deleted account has no old
   session or diary (new independent sign-in is a new account). Restart and
   recheck durability. Do not point two app processes at the same bind or
   route traffic to an unverified restore.

## Qualification handoff

The PR preview and tag workflow deliberately fail if either required hook,
`tools/w5-release-gate.sh` or `tools/w6-production-gate.sh`, is missing. Both
run after the .NET/TypeScript checks and W0/W1/W3 guest, SMTP and private browser
tests against the loaded candidate. Neither hook may silently skip a required
gate. Both get `W6_CANDIDATE_IMAGE`, `W6_CANDIDATE_ID`,
`W6_MANIFEST_DIGEST`, `W6_BROWSERS=chromium,webkit`,
`PLAYWRIGHT_BROWSERS_PATH`, and a fresh `W6_WORK_ROOT` inside the runner
workspace. Use disposable files/mail, check running container image IDs,
do not rebuild, and clean up even on failure.

- **W5 / photo and edit acceptance:** `tools/w5-release-gate.sh` uses the
  loaded candidate and an isolated fake provider to exercise photo proposals,
  chat corrections, explicit confirmation, offline inference and manual
  fallback in Chromium and WebKit. The release preview uses this exact-image
  gate, not the standalone W5 PR smoke mode.
- **W6 / Proof:** `tools/w6-production-gate.sh` renders the production Compose
  plans with the candidate manifest and synthetic mounts; it also renders the
  optional Ollama overlay when present without starting it. Its test-only
  Compose override runs the exact loaded image ID with `pull_policy: never`,
  separate private `1654:1654` binds and loopback-published test endpoints.
  It uses a single trusted Docker-local TLS proxy and a disposable Mailpit
  that requires STARTTLS. Chromium and WebKit run the guest and private diary
  tests against `/nomnomcam`, with certificate verification on and a disposable
  CA scoped to the test process tree. WebKit on the hosted Linux runner is
  not a substitute for real Safari or Android device checks.
  A separate two-account test checks real mail, secure cookies, manual diary
  persistence across restart, and a cold restore to a fresh bind. It replays
  a fresh post-snapshot deletion offline, clears backed-up sessions/challenges,
  and checks that fresh login sees the surviving meal but not the deleted
  account's history. Test data, logs, certificate keys and ledgers are cleaned
  up and never uploaded. The tag job checks the exact tested manifest again
  before publication.

Daemon-free deployment checks: `python3 -B tools/test_release_operations.py`.
These render the actual relay, authenticated, and optional local model Compose
plans with synthetic bind files and simulated POSIX ownership/modes. They
also check the test-only overlay, run the proxy over loopback TLS (Node and
OpenSSL required), and exercise ledger freshness and publication guards.
They do not replace a hosted gate, actual authenticated/public pull checks,
or an app restore drill.
