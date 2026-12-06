import io
import json
import os
import runpy
import stat
import subprocess
import tempfile
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
CONFIG = runpy.run_path(str(ROOT / "tools/check-production-config.py"))
PUBLISH = runpy.run_path(str(ROOT / "tools/publish-ghcr.py"))
DIGEST = "sha256:" + "a" * 64
VERSION_TAG = "v0.1.0"
COMMIT_TAG = "sha-" + "0" * 40


class ProductionComposeTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="ops-config-", dir=ROOT)
        self.addCleanup(scratch.cleanup)
        self.install = Path(scratch.name) / "host with space" / "nomnomcam"
        (self.install / "data/keys").mkdir(parents=True, mode=0o700)
        (self.install / "data").chmod(0o700)
        (self.install / "secrets").mkdir(mode=0o700)
        self.key = self.install / "secrets/identity.key"
        self.key.write_bytes(b"A" * 43 + b"=\n")
        self.key.chmod(0o400)
        self.password = self.install / "secrets/smtp.password"
        self.password.write_text("synthetic-test-password\n")
        self.password.chmod(0o600)
        self.env = {
            **os.environ,
            "DOCKER_CONFIG": str(Path(scratch.name) / "docker-cli"),
            "DOCKER_DATA": str(self.install.parent),
            "NOMNOMCAM_IMAGE_DIGEST": DIGEST,
            "NOMNOMCAM_PROXY_IP": "192.0.2.2",
            "NOMNOMCAM_SMTP_HOST": "relay.example.test",
            "NOMNOMCAM_SMTP_PORT": "587",
            "NOMNOMCAM_SMTP_FROM": "release@example.test",
            "NOMNOMCAM_PORT": "8920",
            "NOMNOMCAM_SMTP_USERNAME": "fixture",
        }

    def compose(self, authenticated=False):
        args = ["docker", "compose", "--env-file", "/dev/null", "-f", "compose.production.yaml"]
        if authenticated:
            args += ["-f", "deploy/compose.production.smtp.yaml"]
        return subprocess.run(args + ["config", "--no-path-resolution", "--format", "json"],
                              cwd=ROOT, env=self.env, text=True, capture_output=True)

    def rendered(self, authenticated=False):
        result = self.compose(authenticated)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def check_fixture(self, config, **mode_overrides):
        # Git worktrees on FUSE can report 0777 after chmod; synthesize POSIX uid/gid/modes, not paths or file contents.
        modes = {"data": 0o700, "keys": 0o700, "identity.key": 0o400, "smtp.password": 0o600, **mode_overrides}
        original_stat = Path.stat

        def fake_stat(path, *args, **kwargs):
            info = original_stat(path, *args, **kwargs)
            if path.name not in modes:
                return info
            return SimpleNamespace(st_uid=1654, st_gid=1654, st_size=info.st_size,
                                   st_mode=stat.S_IFMT(info.st_mode) | modes[path.name])

        with patch.object(Path, "stat", fake_stat):
            CONFIG["check"](config)

    def test_relay_mount_preserves_isolation_and_core_health(self):
        config = self.rendered()
        self.check_fixture(config)
        self.assertEqual(list(config["services"]), ["nomnomcam"])
        app = config["services"]["nomnomcam"]
        self.assertEqual(app["image"], f"ghcr.io/long2know/nomnomcam@{DIGEST}")
        self.assertEqual(app["user"], "1654:1654")
        self.assertEqual(app["cap_drop"], ["ALL"])
        self.assertIn("no-new-privileges:true", app["security_opt"])
        self.assertEqual(list(app["networks"]), ["default"])
        self.assertEqual([(port["host_ip"], str(port["published"]), port["target"]) for port in app["ports"]],
                         [("127.0.0.1", "8920", 8080)])
        self.assertEqual(app["healthcheck"]["test"], ["CMD", "dotnet", "NomNomCam.Api.dll", "--health-probe"])
        self.assertEqual(app["environment"]["BASE_URL"], "/nomnomcam")
        self.assertNotIn("NomNomCam__Identity__Smtp__Username", app["environment"])
        self.assertNotIn("NomNomCam__Identity__Smtp__PasswordFile", app["environment"])
        self.assertEqual([mount["target"] for mount in app["volumes"]], ["/data", "/run/nomnomcam/identity.key"])

    def test_authentication_overlay_requires_private_read_only_password_file(self):
        config = self.rendered(authenticated=True)
        self.check_fixture(config)
        env = config["services"]["nomnomcam"]["environment"]
        self.assertEqual(env["NomNomCam__Identity__Smtp__Username"], "fixture")
        self.assertEqual(env["NomNomCam__Identity__Smtp__PasswordFile"], "/run/nomnomcam/smtp.password")
        self.assertNotIn("synthetic-test-password", json.dumps(config))
        with self.assertRaisesRegex(ValueError, "mode for /run/nomnomcam/smtp.password"):
            self.check_fixture(config, **{"smtp.password": 0o644})

    def test_missing_mount_cannot_be_implicitly_created(self):
        self.key.unlink()
        with self.assertRaisesRegex(ValueError, "Precreate the host path for /run/nomnomcam/identity.key"):
            self.check_fixture(self.rendered())
        self.assertFalse(self.key.exists())

    def test_loose_data_or_keyring_mode_blocks_start(self):
        config = self.rendered()
        for directory, target in [("data", "/data"), ("keys", "/data/keys")]:
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, f"mode for {target}\\.$"):
                self.check_fixture(config, **{directory: 0o750})

    def test_missing_digest_and_invalid_interpolated_values_are_rejected(self):
        del self.env["NOMNOMCAM_IMAGE_DIGEST"]
        result = self.compose()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Set the approved sha256 manifest digest", result.stderr)
        for name, value, reason in [
            ("NOMNOMCAM_IMAGE_DIGEST", "sha256:abc", "full lowercase sha256 digest"),
            ("NOMNOMCAM_PROXY_IP", "192.0.2.0/24", "exactly one literal proxy IP"),
        ]:
            with self.subTest(name=name):
                env = self.env
                self.env = {**env, "NOMNOMCAM_IMAGE_DIGEST": DIGEST, name: value}
                try:
                    with self.assertRaisesRegex(ValueError, reason):
                        self.check_fixture(self.rendered())
                finally:
                    self.env = env

    def test_invalid_key_blocks_start_even_if_compose_can_render(self):
        self.key.chmod(0o600)
        self.key.write_bytes(b"not-a-base64-32-byte-key")
        with self.assertRaisesRegex(ValueError, "base64-encoded 32-byte key"):
            self.check_fixture(self.rendered())


class PublicationTests(unittest.TestCase):
    def test_conflict_on_either_tag_prevents_writing_any_tag(self):
        refs = {COMMIT_TAG: "sha256:" + "b" * 64}
        with self.assertRaisesRegex(RuntimeError, f"{COMMIT_TAG}.*refusing to overwrite"):
            PUBLISH["publish_immutable"]((VERSION_TAG, COMMIT_TAG), DIGEST, refs.get,
                                         lambda tag: self.fail(f"unexpected registry write to {tag}"))

    def test_missing_tag_is_added_and_both_tags_and_digest_are_verified(self):
        refs = {VERSION_TAG: DIGEST}
        written = []
        seen = []

        def lookup(ref):
            seen.append(ref)
            return refs.get(ref)

        def put(tag):
            written.append(tag)
            refs[tag] = refs[DIGEST] = DIGEST

        PUBLISH["publish_immutable"]((VERSION_TAG, COMMIT_TAG), DIGEST, lookup, put)
        self.assertEqual(written, [COMMIT_TAG])
        self.assertEqual(seen[-3:], [VERSION_TAG, COMMIT_TAG, DIGEST])
        refs[DIGEST] = None
        with self.assertRaisesRegex(RuntimeError, "does not resolve to the tested manifest"):
            PUBLISH["publish_immutable"]((VERSION_TAG, COMMIT_TAG), DIGEST, lookup, put)

    def test_only_oci_missing_references_allow_a_new_tag(self):
        lookup = PUBLISH["lookup"]
        for status, body, is_missing in [
            (404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}', True),
            (404, b'{"errors":[{"code":"NAME_UNKNOWN"}]}', True),
            (404, b'<html>Not found</html>', False),
            (403, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}', False),
        ]:
            error = urllib.error.HTTPError("https://ghcr.io/", status, "fixture", {}, io.BytesIO(body))
            with self.subTest(status=status, body=body), patch.dict(
                lookup.__globals__, registry_request=Mock(side_effect=error)
            ):
                if is_missing:
                    self.assertIsNone(lookup(VERSION_TAG, "fixture"))
                else:
                    with self.assertRaisesRegex(RuntimeError, f"HTTP {status}"):
                        lookup(VERSION_TAG, "fixture")

    def test_ghcr_manifest_header_must_match_returned_bytes(self):
        with io.BytesIO(b'{"newManifest":true}') as response:
            response.headers = {"Docker-Content-Digest": DIGEST}
            lookup = PUBLISH["lookup"]
            with patch.dict(lookup.__globals__, registry_request=lambda *_: response):
                with self.assertRaisesRegex(RuntimeError, "does not match the digest header"):
                    lookup(VERSION_TAG, "fixture")


if __name__ == "__main__":
    unittest.main()
