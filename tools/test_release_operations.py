import http.client
import io
import json
import os
import runpy
import select
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
CONFIG = runpy.run_path(str(ROOT / "tools/check-production-config.py"))
PUBLISH = runpy.run_path(str(ROOT / "tools/publish-ghcr.py"))
STORAGE = runpy.run_path(str(ROOT / "tools/w6/storage.py"))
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
        self.settings = Path(scratch.name) / "fixture.env"
        self.password = self.install / "secrets/smtp.password"
        self.password.write_text("synthetic-test-password\n")
        self.password.chmod(0o600)
        self.env = {
            "PATH": os.environ["PATH"], "HOME": scratch.name,
            "DOCKER_CONFIG": str(Path(scratch.name) / "docker-cli"),
            "DOCKER_DATA": str(self.install.parent),
        }
        self.settings.write_text("NOMNOMCAM_ACCOUNTS_ENABLED=true\nNOMNOMCAM_SMTP_ENABLED=true\n"
                                 "NOMNOMCAM_SMTP_HOST=mailpit\nNOMNOMCAM_SMTP_PORT=1025\n"
                                 "NOMNOMCAM_SMTP_USERNAME=fixture\nNOMNOMCAM_SMTP_PASSWORD='synthetic#test'\n"
                                 "NOMNOMCAM_SMTP_FROM=release@example.test\n")

    def compose(self, authenticated=False, override=None, profile=None, use_settings=False):
        args = ["docker", "compose", "--env-file", str(self.settings) if use_settings or authenticated else "/dev/null",
                "-f", "compose.production.yaml"]
        if authenticated:
            args += ["-f", "deploy/compose.production.smtp.yaml"]
        for overlay in ([override] if isinstance(override, str) else override or []):
            args += ["-f", overlay]
        if profile:
            args += ["--profile", profile]
        return subprocess.run(args + ["config", "--no-path-resolution", "--format", "json"],
                              cwd=ROOT, env=self.env, text=True, capture_output=True)

    def rendered(self, authenticated=False, override=None, profile=None, use_settings=False):
        result = self.compose(authenticated, override, profile, use_settings)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def check_fixture(self, config, owner=(1000, 1000), **mode_overrides):
        # Git worktrees on FUSE can report 0777 after chmod; synthesize POSIX uid/gid/modes, not paths or file contents.
        modes = {"smtp.password": 0o600, **mode_overrides}
        original_stat = Path.stat

        def fake_stat(path, *args, **kwargs):
            info = original_stat(path, *args, **kwargs)
            if path.name not in modes:
                return info
            return SimpleNamespace(st_uid=owner[0], st_gid=owner[1], st_size=info.st_size,
                                   st_mode=stat.S_IFMT(info.st_mode) | modes[path.name])

        with patch.object(Path, "stat", fake_stat):
            CONFIG["check"](config)

    def test_relay_mount_preserves_isolation_and_core_health(self):
        (self.install / "data/keys").rmdir()
        config = self.rendered()
        self.check_fixture(config)
        self.assertEqual(list(config["services"]), ["nomnomcam"])
        app = config["services"]["nomnomcam"]
        self.assertEqual((app["image"], app["platform"], app["pull_policy"]),
                         ("ghcr.io/long2know/nomnomcam:latest", "linux/amd64", "always"))
        self.assertEqual(app["user"], "1000:1000")
        self.assertEqual(app["cap_drop"], ["ALL"])
        self.assertIn("no-new-privileges:true", app["security_opt"])
        self.assertEqual(list(app["networks"]), ["default"])
        self.assertEqual([(port["host_ip"], str(port["published"]), port["target"]) for port in app["ports"]],
                         [("127.0.0.1", "8920", 8080)])
        self.assertEqual(app["healthcheck"]["test"], ["CMD", "dotnet", "NomNomCam.Api.dll", "--health-probe"])
        self.assertEqual(app["environment"], {
            "ASPNETCORE_ENVIRONMENT": "Production", "BASE_URL": "/nomnomcam",
            "NomNomCam__DataDirectory": "/data", "NomNomCam__BehindHttpsProxy": "true",
            "NomNomCam__Copilot__Enabled": "false", "NomNomCam__Copilot__ClientId": "",
            "NomNomCam__Azure__ApiKey": "", "NomNomCam__Azure__Endpoint": "", "NomNomCam__Azure__ApiVersion": "",
            "NomNomCam__Azure__ApiMode": "", "NomNomCam__Azure__Deployment": "", "NomNomCam__Azure__ResourceName": "",
            "NomNomCam__CopilotFoodResearch__Enabled": "false", "NomNomCam__CopilotFoodResearch__FdcApiKey": "",
            "NomNomCam__Accounts__Enabled": "false", "NomNomCam__Smtp__Enabled": "false",
            "NomNomCam__Smtp__Host": "mail.gmx.com", "NomNomCam__Smtp__Port": "587",
            "NomNomCam__Smtp__Security": "starttls", "NomNomCam__Smtp__Username": "",
            "NomNomCam__Smtp__Password": "", "NomNomCam__Smtp__From": "",
        })
        self.assertEqual([mount["target"] for mount in app["volumes"]], ["/data"])

    def test_azure_operator_settings_match_example_and_both_compose_files(self):
        bindings = {"ApiKey": ("OPENAI_API_KEY", "synthetic-azure-fixture"), "Deployment": ("OPENAI_DEPLOYMENT", "gpt-6.2-sol"),
                    "Endpoint": ("OPENAI_ENDPOINT", "https://fixture-foundry.services.ai.azure.com"), "ApiVersion": ("OPENAI_API_VERSION", "2025-01-01-preview"),
                    "ApiMode": ("OPENAI_API_MODE", "responses"), "ResourceName": ("RESOURCE_NAME", "fixture-resource")}
        example = (ROOT / ".env.example").read_text().splitlines()
        self.assertEqual({line for line in example if line.startswith("NOMNOMCAM_AZURE_")},
                         {"NOMNOMCAM_AZURE_" + name + "=" for name, _ in bindings.values()})
        for compose in ("compose.yaml", "compose.production.yaml"):
            for enabled in (False, True):
                with self.subTest(compose=compose, enabled=enabled):
                    env = dict(self.env, AZURE_OPENAI_API_KEY="ignored-generic-fixture")
                    if enabled:
                        env.update({"NOMNOMCAM_AZURE_" + name: value for name, value in bindings.values()})
                    result = subprocess.run(["docker", "compose", "--env-file", "/dev/null", "-f", compose, "config", "--format", "json"],
                                            env=env, cwd=ROOT, text=True, capture_output=True, check=True)
                    actual = json.loads(result.stdout)["services"]["nomnomcam"]["environment"]
                    self.assertEqual({k: v for k, v in actual.items() if k.startswith("NomNomCam__Azure__")},
                                     {"NomNomCam__Azure__" + field: value if enabled else "" for field, (_, value) in bindings.items()})

    def test_dotenv_smtp_aliases_and_canonical_priority(self):
        config = self.rendered(use_settings=True)
        self.check_fixture(config)
        env = config["services"]["nomnomcam"]["environment"]
        self.assertEqual((env["NomNomCam__Accounts__Enabled"], env["NomNomCam__Smtp__Enabled"]), ("true", "true"))
        self.assertEqual((env["NomNomCam__Smtp__Username"], env["NomNomCam__Smtp__Password"]),
                         ("fixture", "synthetic#test"))
        with self.settings.open("a") as settings:
            settings.write("NomNomCam__Smtp__Host=canonical.example.test\nNomNomCam__Smtp__Username=\nNomNomCam__Smtp__Password=\n")
        config = self.rendered(use_settings=True)
        self.check_fixture(config)
        env = config["services"]["nomnomcam"]["environment"]
        self.assertEqual((env["NomNomCam__Smtp__Host"], env["NomNomCam__Smtp__Username"], env["NomNomCam__Smtp__Password"]),
                         ("canonical.example.test", "", ""))

    def test_custom_base_changes_only_the_published_app_mount_setting(self):
        baseline = self.rendered()
        self.settings.write_text("BASE_URL=/another-service\n")
        self.assertEqual(self.rendered(use_settings=True), baseline)
        with self.settings.open("a") as settings:
            settings.write("NOMNOMCAM_BASE_URL=/preview/diary\n")
        config = self.rendered(use_settings=True)
        self.check_fixture(config)
        expected = baseline["services"]["nomnomcam"]
        expected["environment"]["BASE_URL"] = "/preview/diary"
        self.assertEqual(config["services"]["nomnomcam"], expected)

    def test_authentication_overlay_requires_private_read_only_password_file(self):
        config = self.rendered(authenticated=True)
        self.check_fixture(config)
        env = config["services"]["nomnomcam"]["environment"]
        self.assertEqual(env["NomNomCam__Smtp__Username"], "fixture")
        self.assertEqual(env["NomNomCam__Smtp__Password"], "")
        self.assertEqual(env["NomNomCam__Smtp__PasswordFile"], "/run/nomnomcam/smtp.password")
        self.assertNotIn("synthetic-test-password", json.dumps(config))
        with self.assertRaisesRegex(ValueError, "mode for /run/nomnomcam/smtp.password"):
            self.check_fixture(config, **{"smtp.password": 0o644})

    def test_precreated_binds_accept_explicit_or_omitted_false_defaults(self):
        for bind in ({"create_host_path": False}, {}, None):
            with self.subTest(bind=bind):
                config = self.rendered(authenticated=True)
                for mount in config["services"]["nomnomcam"]["volumes"]:
                    if bind is None:
                        mount.pop("bind", None)
                    else:
                        mount["bind"] = bind
                self.check_fixture(config)

    def test_optional_food_research_forwards_only_a_model_and_private_read_only_key_mount(self):
        key = self.install / "secrets/google-food.key"
        key.write_text("synthetic-nonworking-file\n")
        self.env["NOMNOMCAM_GOOGLE_FOOD_MODEL"] = "gemini-3.1-flash-lite"
        config = self.rendered(authenticated=True, override="deploy/compose.food-research.yaml")
        self.check_fixture(config, **{"google-food.key": 0o400})
        app = config["services"]["nomnomcam"]
        self.assertNotIn("synthetic-nonworking-file", json.dumps(config))
        self.assertEqual(app["environment"]["NomNomCam__FoodResearch__Google__Enabled"], "true")
        with self.assertRaisesRegex(ValueError, "mode for /run/nomnomcam/google-food.key"):
            self.check_fixture(config, **{"google-food.key": 0o644})
        mount = next(m for m in app["volumes"] if m["target"] == "/run/nomnomcam/google-food.key")
        mount["read_only"] = False
        with self.assertRaisesRegex(ValueError, "precreated read-only bind"):
            self.check_fixture(config, **{"google-food.key": 0o400})

    def test_precreated_binds_reject_mkdir_and_invalid_mount_settings(self):
        for override in (
            {"bind": {"create_host_path": True}},
            {"bind": {"create_host_path": 0}},
            {"bind": None},
            {"type": "volume"},
            {"read_only": True},
        ):
            with self.subTest(override=override):
                config = self.rendered()
                data = next(mount for mount in config["services"]["nomnomcam"]["volumes"] if mount["target"] == "/data")
                data.update(override)
                with self.assertRaisesRegex(ValueError, "/data must use a precreated writable bind"):
                    self.check_fixture(config)

    def test_notebook_overlays_use_distinct_restricted_mounts_without_enabling_byo(self):
        prefix = CONFIG["NOTEBOOK"]
        a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        b = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
        self.env.update(NOMNOMCAM_COPILOT_NOTEBOOK_APP_ID="123", NOMNOMCAM_COPILOT_NOTEBOOK_INSTALLATION_ID="456")
        for variant, mode, ids, filename, target in [
                ("owner", "operator_personal", a, "copilot.token", CONFIG["NOTEBOOK_TOKEN"]),
                ("org", "organization", f"{a},{b}", "copilot-app.pem", CONFIG["NOTEBOOK_KEY"])]:
            with self.subTest(mode=mode):
                self.env["NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS"] = ids
                path = self.install / "secrets" / filename
                path.write_text("synthetic-nonworking-file")
                config = self.rendered(override=f"deploy/compose.copilot-{variant}.yaml")
                app = config["services"]["nomnomcam"]
                env = app["environment"]
                self.assertEqual((env[prefix + "Mode"], env[prefix + "AccountIds"]), (mode, ids))
                self.assertEqual(env["NomNomCam__Copilot__Enabled"], "false")
                self.assertNotIn("synthetic-nonworking-file", json.dumps(config))
                self.assertEqual({"/data", target}, {m["target"] for m in app["volumes"]})
                self.check_fixture(config, **{filename: 0o400})
                with self.assertRaisesRegex(ValueError, "mode for Notebook Copilot secret"):
                    self.check_fixture(config, **{filename: 0o644})
                mount = next(m for m in app["volumes"] if m["target"] == target)
                self.assertEqual(mount["source"], str(path))
                mount["read_only"] = False
                with self.assertRaisesRegex(ValueError, "read-only bind"):
                    self.check_fixture(config, **{filename: 0o400})
                mount["read_only"] = True
                for field, value in [(prefix + "AccountIds", f"{a},{b}" if variant == "owner" else f"{a},*"),
                                     (prefix + "MintUrl", "https://example.test/"), ("GH_TOKEN", "synthetic")]:
                    with patch.dict(env, {field: value}), self.assertRaises(ValueError):
                        self.check_fixture(config, **{filename: 0o400})

    def test_missing_mount_cannot_be_implicitly_created(self):
        (self.install / "data/keys").rmdir()
        (self.install / "data").rmdir()
        with self.assertRaisesRegex(ValueError, "Precreate the host path for /data"):
            self.check_fixture(self.rendered())
        self.assertFalse((self.install / "data").exists())

    def test_global_organization_overlay_requires_explicit_audience_and_warns_about_future_signups(self):
        prefix = CONFIG["NOTEBOOK"]
        allowed, global_org = "deploy/compose.copilot-org.yaml", "deploy/compose.copilot-org-all.yaml"
        self.env.update(NOMNOMCAM_COPILOT_NOTEBOOK_APP_ID="123", NOMNOMCAM_COPILOT_NOTEBOOK_INSTALLATION_ID="456")
        key = self.install / "secrets/copilot-app.pem"
        key.write_text("synthetic-nonworking-key")
        self.assertNotEqual(self.compose(override=allowed).returncode, 0)  # No list never widens the usual overlay.
        config = self.rendered(override=global_org)
        app = config["services"]["nomnomcam"]
        env = app["environment"]
        self.assertEqual({k: v for k, v in env.items() if k.startswith(prefix)}, {
            prefix + "Mode": "organization", prefix + "Audience": "all_verified_accounts", prefix + "AppId": "123",
            prefix + "InstallationId": "456", prefix + "PrivateKeyFile": CONFIG["NOTEBOOK_KEY"]})
        self.assertEqual(env["NomNomCam__Copilot__Enabled"], "false")
        self.assertEqual({"/data", CONFIG["NOTEBOOK_KEY"]}, {m["target"] for m in app["volumes"]})
        mount = next(m for m in app["volumes"] if m["target"] == CONFIG["NOTEBOOK_KEY"])
        self.assertTrue(mount["read_only"])
        self.assertEqual(mount["source"], str(key))
        with patch("sys.stderr", new_callable=io.StringIO) as warning:
            self.check_fixture(config, **{key.name: 0o400})
        self.assertIn("including future public signups", warning.getvalue())
        self.assertIn("organization's Copilot credits", warning.getvalue())
        for field, value in [("AccountIds", ""), ("AccountIds", "*"), ("Mode", "operator_personal"), ("Audience", "*"),
                             ("AppId", ""), ("InstallationId", ""), ("TokenFile", CONFIG["NOTEBOOK_TOKEN"])]:
            with self.subTest(field=field), patch.dict(env, {prefix + field: value}), self.assertRaises(ValueError):
                self.check_fixture(config, **{key.name: 0o400})
        for name in ["NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS", prefix + "AccountIds"]:
            with self.subTest(name=name), patch.dict(self.env, {name: ""}), self.assertRaisesRegex(ValueError, "no AccountIds"):
                self.check_fixture(self.rendered(override=global_org), **{key.name: 0o400})
        self.env["NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS"] = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        combined = self.rendered(override=[allowed, global_org])
        with self.assertRaisesRegex(ValueError, "no AccountIds"):
            self.check_fixture(combined, **{key.name: 0o400})

    def test_preflight_leaves_restored_storage_access_to_the_container_user(self):
        config = self.rendered()
        data = self.install / "data"
        lookup = data / "identity.lookup.v1"
        lookup.write_text("synthetic protected lookup content")
        for data_mode, keys_mode, lookup_mode in [(0o755, 0o755, 0o644), (0o775, 0o750, 0o640)]:
            with self.subTest(data_mode=oct(data_mode), keys_mode=oct(keys_mode), lookup_mode=oct(lookup_mode)):
                self.check_fixture(config, owner=(2000, 3000),
                                   **{"data": data_mode, "keys": keys_mode, "identity.lookup.v1": lookup_mode})

    def test_preflight_rejects_symlinked_or_wrong_type_storage(self):
        config = self.rendered()
        data = self.install / "data"
        keys = data / "keys"
        keys.rmdir()
        keys.symlink_to(self.install / "secrets", target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "Incorrect file type for /data/keys"):
            self.check_fixture(config)
        keys.unlink()
        keys.mkdir()
        lookup = data / "identity.lookup.v1"
        lookup.mkdir()
        with self.assertRaisesRegex(ValueError, "Incorrect file type for /data/identity.lookup.v1"):
            self.check_fixture(config)
        lookup.rmdir()
        lookup.symlink_to(data / "missing-key")
        with self.assertRaisesRegex(ValueError, "Incorrect file type for /data/identity.lookup.v1"):
            self.check_fixture(config)

    def test_missing_storage_root_and_invalid_interpolated_values_are_rejected(self):
        root = self.env.pop("DOCKER_DATA")
        result = self.compose()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Set DOCKER_DATA", result.stderr)
        self.env["DOCKER_DATA"] = root
        for name, value, reason in [
            ("NOMNOMCAM_PRODUCTION_IMAGE", "ghcr.io/long2know/nomnomcam@sha256:abc", "full sha256 digest"),
            ("NOMNOMCAM_UID", "0", "numeric non-root UID and GID"),
        ]:
            with self.subTest(name=name):
                env = self.env
                self.env = {**env, name: value}
                try:
                    with self.assertRaisesRegex(ValueError, reason):
                        self.check_fixture(self.rendered())
                finally:
                    self.env = env

    def test_pinned_image_and_configurable_uid_gid(self):
        self.env.update(NOMNOMCAM_PRODUCTION_IMAGE=f"ghcr.io/long2know/nomnomcam@{DIGEST}",
                        NOMNOMCAM_PULL_POLICY="never", NOMNOMCAM_UID="1700", NOMNOMCAM_GID="1701",
                        NOMNOMCAM_HOST_PORT="9998")
        config = self.rendered()
        app = config["services"]["nomnomcam"]
        self.assertEqual((app["image"], app["pull_policy"]), (self.env["NOMNOMCAM_PRODUCTION_IMAGE"], "never"))
        self.assertEqual(app["user"], "1700:1701")
        self.assertEqual((app["ports"][0]["host_ip"], str(app["ports"][0]["published"])), ("127.0.0.1", "9998"))
        self.check_fixture(config)

    def check_model_app(self, config, base):
        self.check_fixture(config)
        app = config["services"]["nomnomcam"]
        for field in ("image", "ports", "user", "volumes"):
            self.assertEqual(app[field], base[field], field)
        self.assertNotIn("build", app)
        self.assertEqual(app["environment"]["NomNomCam__AI__CloudAllowed"], "false")
        self.assertEqual(app["environment"]["NomNomCam__AI__Profiles__local__Model"],
                         self.env.get("NOMNOMCAM_OLLAMA_MODEL") or "qwen3.5:latest")
        self.assertEqual(app["environment"]["NomNomCam__AI__Profiles__local__Digest"],
                         self.env.get("NOMNOMCAM_OLLAMA_DIGEST", ""))
        return app

    def test_dedicated_model_overlay_keeps_published_app_and_no_model_ports(self):
        self.env.pop("NOMNOMCAM_LOCAL_AI_ENABLED", None)
        override = "compose.ollama.yaml"
        base = self.rendered()["services"]["nomnomcam"]
        config = self.rendered(override=override, profile="local-ai")
        app = self.check_model_app(config, base)
        self.assertEqual(set(app["networks"]), {"default", "inference"})
        self.assertEqual(app["environment"]["NomNomCam__AI__Enabled"], "false")
        self.assertEqual(app["environment"]["NomNomCam__AI__Profiles__local__Endpoint"], "http://ollama:11434")
        ollama = config["services"]["ollama"]
        self.assertRegex(ollama["image"], r"^ollama/ollama:[0-9.]+@sha256:[0-9a-f]{64}$")
        self.assertIn("local-ai", ollama["profiles"])
        self.assertFalse(ollama.get("ports"), "Ollama must not publish a host port")
        self.assertEqual(set(ollama["networks"]), {"inference"})
        self.assertTrue(config["networks"]["inference"]["internal"])
        self.assertEqual(ollama["environment"]["OLLAMA_NO_CLOUD"], "1")

        self.env["NOMNOMCAM_OLLAMA_MODEL"] = ""
        self.check_model_app(self.rendered(override=override, profile="local-ai"), base)
        self.env.update(NOMNOMCAM_OLLAMA_MODEL="qwen3.5:9b-q4_K_M", NOMNOMCAM_OLLAMA_DIGEST="sha256:" + "b" * 64)
        self.check_model_app(self.rendered(override=override, profile="local-ai"), base)

    def test_devbox_model_overlay_joins_only_operator_named_bridge_and_default(self):
        self.env.pop("NOMNOMCAM_LOCAL_AI_ENABLED", None)
        self.env["DEVBOX_OLLAMA_BRIDGE"] = "synthetic-private-model-bridge"
        override = "deploy/compose.production.devbox-ollama.yaml"
        base = self.rendered(authenticated=True)["services"]["nomnomcam"]
        config = self.rendered(authenticated=True, override=override)
        app = self.check_model_app(config, base)
        self.assertEqual(set(config["services"]), {"nomnomcam"})
        self.assertEqual(set(app["networks"]), {"default", "devbox-inference"})
        bridge = config["networks"]["devbox-inference"]
        self.assertTrue(bridge["external"])
        self.assertEqual(bridge["name"], "synthetic-private-model-bridge")
        env = app["environment"]
        self.assertEqual(env["NomNomCam__AI__Enabled"], "false")
        self.assertEqual(env["NomNomCam__AI__Profiles__local__Endpoint"], "http://desktop-ollama:11434")

        self.env["NOMNOMCAM_OLLAMA_MODEL"] = ""
        self.check_model_app(self.rendered(authenticated=True, override=override), base)
        self.env.update(NOMNOMCAM_OLLAMA_MODEL="qwen3.5:9b-q4_K_M", NOMNOMCAM_OLLAMA_DIGEST="sha256:" + "b" * 64)
        self.check_model_app(self.rendered(authenticated=True, override=override), base)
        del self.env["DEVBOX_OLLAMA_BRIDGE"]
        result = self.compose(authenticated=True, override=override)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Set the name of the private DevBox Ollama bridge", result.stderr)

    def test_test_only_overlay_uses_loaded_runtime_and_stays_on_loopback(self):
        self.env.update(W6_CANDIDATE_ID=DIGEST, W6_RUN_DIR=str(self.install.parent), NOMNOMCAM_HOST_PORT="0")
        result = self.compose(override="tools/w6/compose.yaml", use_settings=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        services = json.loads(result.stdout)["services"]
        app = services["nomnomcam"]
        self.assertEqual((app["image"], app["pull_policy"]), (DIGEST, "never"))
        self.assertNotIn("build", app)
        env = app["environment"]
        self.assertFalse(any(name.startswith(("NomNomCam__Identity__", "NomNomCam__TrustedProxies")) for name in env))
        self.assertEqual(env["NomNomCam__BehindHttpsProxy"], "true")
        self.assertEqual(env["NomNomCam__Smtp__Security"], "starttls")
        inbox = services["mailpit"]["environment"]
        self.assertEqual(inbox["MP_SMTP_REQUIRE_STARTTLS"], "true")
        self.assertEqual(inbox["MP_SMTP_AUTH"], f'{env["NomNomCam__Smtp__Username"]}:{env["NomNomCam__Smtp__Password"]}')
        trusted = next(mount for mount in app["volumes"] if mount["target"] == env["SSL_CERT_FILE"])
        self.assertEqual(trusted["source"], str(self.install.parent / "mailpit/mailpit.crt"))
        self.assertTrue(trusted["read_only"])
        self.assertEqual({name: [(port["host_ip"], port["target"], str(port.get("published", "0")))
                                 for port in service["ports"]] for name, service in services.items()},
                         {"nomnomcam": [("127.0.0.1", 8080, "0")], "proxy": [("127.0.0.1", 8443, "0")],
                          "mailpit": [("127.0.0.1", 8025, "0")]})

    def test_runtime_mount_check_matches_rendered_fixture_and_rejects_substitutions(self):
        run = self.install.parent
        self.env.update(W6_CANDIDATE_ID=DIGEST, W6_RUN_DIR=str(run))
        app = self.rendered(override="tools/w6/compose.yaml", use_settings=True)["services"]["nomnomcam"]
        mounts = [{"Type": volume["type"], "Source": volume["source"], "Destination": volume["target"],
                   "RW": not volume.get("read_only", False)} for volume in app["volumes"]]
        command = ["jq", "-e", "--arg", "data", str(self.install / "data"), "--arg", "smtp", str(run / "mailpit/mailpit.crt"),
                   "-f", ROOT / "tools/w6/check-runtime-mounts.jq"]

        def verify(runtime):
            return subprocess.run(command, input=json.dumps(runtime), text=True, capture_output=True)

        self.assertEqual(verify(mounts).stdout.strip(), "true")
        smtp = next(mount for mount in mounts if mount["Destination"] == app["environment"]["SSL_CERT_FILE"])
        for field, value in [("Destination", "/run/nomnomcam/unexpected.crt"), ("Source", str(run / "other.crt")), ("RW", True)]:
            with self.subTest(field=field):
                result = verify([{**mount, field: value} if mount is smtp else mount for mount in mounts])
                self.assertEqual((result.returncode, result.stdout.strip()), (1, "false"))
        result = verify([*mounts, {**smtp, "Destination": "/unexpected"}])
        self.assertEqual((result.returncode, result.stdout.strip()), (1, "false"))

    @staticmethod
    def offline_container(app):
        mounts = [{"Type": volume["type"], "Source": volume["source"], "Destination": volume["target"],
                   "RW": not volume.get("read_only", False)} for volume in app["volumes"]]
        return {"Image": app["image"], "Config": {"User": app["user"], "Env": [
                    "COPILOT_TELEMETRY_DISABLED=true", *(f"{k}={v}" for k, v in app["environment"].items())]},
                "Mounts": mounts, "HostConfig": {"NetworkMode": app["network_mode"], "Privileged": False,
                    "LogConfig": {"Type": app["logging"]["driver"]}, "CapDrop": app["cap_drop"], "SecurityOpt": app["security_opt"]}}

    def test_offline_inference_runs_only_the_candidate_and_synthetic_bind(self):
        self.env.update(W6_CANDIDATE_ID=DIGEST, W6_LOCAL_MODEL="synthetic:local", W6_LOCAL_THREADS="4")
        overlay = "tools/w6/compose-offline.yaml"
        config = self.rendered(override=overlay, use_settings=True)
        self.assertEqual(list(config["services"]), ["nomnomcam"])
        app = config["services"]["nomnomcam"]
        self.assertEqual((app["image"], app["pull_policy"], app["user"]), (DIGEST, "never", "1000:1000"))
        self.assertEqual(app["network_mode"], "none")
        self.assertFalse(app.get("ports") or app.get("networks") or app.get("build"))
        self.assertEqual(app["logging"]["driver"], "none")
        env = app["environment"]
        self.assertEqual((env["NomNomCam__Copilot__Enabled"], env["NomNomCam__Copilot__ClientId"]), ("false", ""))
        self.assertEqual(env["NomNomCam__AI__Profiles__local__Endpoint"], "http://127.0.0.1:11434")
        self.assertEqual(env["NomNomCam__AI__CloudAllowed"], "false")
        self.env.update(NOMNOMCAM_COPILOT_ENABLED="true", NOMNOMCAM_COPILOT_CLIENT_ID="Iv23syntheticApp")
        enabled = self.rendered(override=overlay, use_settings=True)
        env.update(NomNomCam__Copilot__Enabled="true", NomNomCam__Copilot__ClientId="Iv23syntheticApp")
        self.assertEqual(enabled, config, "The operator opt-in should change only the connector configuration")

        data = str(self.install / "data")
        runtime = self.offline_container(app)
        mounts = runtime["Mounts"]

        def verify(container):
            return subprocess.run(["jq", "-e", "--arg", "id", DIGEST, "--arg", "data", data,
                                   "-f", ROOT / "tools/w6/check-offline-container.jq"], input=json.dumps([container]),
                                  text=True, capture_output=True)

        self.assertEqual(verify(runtime).stdout.strip(), "true")
        for mutation in [
            {"Image": "sha256:" + "b" * 64},
            {"HostConfig": {**runtime["HostConfig"], "NetworkMode": "default"}},
            {"Mounts": [*mounts, {**mounts[0], "Destination": "/home/app"}]},
            {"Config": {**runtime["Config"], "Env": [*runtime["Config"]["Env"], "GH_TOKEN=fixture-only"]}},
            {"Config": {**runtime["Config"], "Env": [*runtime["Config"]["Env"], "NomNomCam__Copilot__Notebook__Mode=organization"]}},
            {"Config": {**runtime["Config"], "Env": ["COPILOT_TELEMETRY_DISABLED=false"]}},
        ]:
            with self.subTest(field=next(iter(mutation))):
                result = verify({**runtime, **mutation})
                self.assertEqual((result.returncode, result.stdout.strip()), (1, "false"))

    def test_offline_owner_overlay_is_an_exclusive_single_file_exception(self):
        owner = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        self.env.update(W6_CANDIDATE_ID=DIGEST, W6_LOCAL_MODEL="synthetic:local", W6_LOCAL_THREADS="4",
                        NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS=owner)
        offline = "tools/w6/compose-offline.yaml"
        baseline = self.offline_container(self.rendered(override=offline, use_settings=True)["services"]["nomnomcam"])
        rendered = self.rendered(override=[offline, "deploy/compose.copilot-owner.yaml"], use_settings=True)
        self.assertEqual(list(rendered["services"]), ["nomnomcam"])
        app = rendered["services"]["nomnomcam"]
        self.assertFalse(app.get("ports") or app.get("networks") or app.get("build"))
        actual = self.offline_container(app)

        def verify(container, accepted=False, gate="owner", configured=owner):
            result = subprocess.run(["jq", "-e", "--arg", "id", DIGEST, "--arg", "data", str(self.install / "data"),
                                     "--arg", "file", str(self.install / "secrets/copilot.token"), "-f",
                                     ROOT / f"tools/w6/check-offline-{gate}.jq"], input=json.dumps([container]),
                                    env={**self.env, "NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS": configured}, text=True, capture_output=True)
            self.assertEqual((result.returncode, result.stdout.strip()), (0, "true") if accepted else (1, "false"))

        verify(actual, True)
        verify(baseline)
        verify(actual, gate="container")  # The old zero-credential gate has not gained an exception.
        verify(actual, configured=owner + "," + owner)
        data, secret = sorted(actual["Mounts"], key=lambda m: m["Destination"])
        env = actual["Config"]["Env"]
        for mutation in [
                {"Image": "sha256:" + "b" * 64}, {"Config": {**actual["Config"], "User": "0:0"}},
                {"HostConfig": {**actual["HostConfig"], "NetworkMode": "default"}},
                {"Mounts": [data, {**secret, "RW": True}]}, {"Mounts": [data, {**secret, "Source": data["Source"]}]},
                {"Mounts": [data, secret, {**secret, "Destination": "/home/app"}]},
                {"Config": {**actual["Config"], "Env": [*env, "GH_TOKEN=synthetic"]}},
                {"Config": {**actual["Config"], "Env": [*env, "NomNomCam__Copilot__Enabled=true"]}},
                {"Config": {**actual["Config"], "Env": [v.replace(owner, owner + "," + owner) for v in env]}}]:
            with self.subTest(field=next(iter(mutation))):
                verify({**actual, **mutation})


class ProductionGateFixtureTests(unittest.TestCase):
    def test_offline_notebook_owner_status_probe(self):
        result = subprocess.run(["node", "--test", ROOT / "tools/w6/notebook-owner-status.test.mjs"],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_native_probe_requires_version_callback_and_clean_exit_without_forwarding_credentials(self):
        marker = "Copilot SDK in-process runtime 1.0.122 is available."
        with tempfile.TemporaryDirectory(prefix="w6-native-", dir=ROOT) as directory:
            fixture = Path(directory)
            docker = fixture / "docker"
            docker.write_text("""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(__file__).parent
if sys.argv[1] != "run":
    sys.exit(1)
(root / "invocation").write_text(json.dumps([sys.argv[2:], sorted(os.environ)]))
output, code = json.loads((root / "result").read_text())
print(output)
print("private-fixture-diagnostic", file=sys.stderr)
sys.exit(code)
""")
            docker.chmod(0o700)
            env = {"PATH": f"{fixture}:{os.environ['PATH']}", "HOME": str(fixture), "DOCKER_HOST": "unix:///fixture.sock",
                   "GH_TOKEN": "synthetic-only", "GITHUB_TOKEN": "synthetic-only", "HTTPS_PROXY": "unused"}
            for output, code, passed in [(marker, 0, True), (marker, 1, False), ("healthy", 0, False),
                                         (marker.replace("1.0.122", "0.0.0"), 0, False)]:
                with self.subTest(output=output, code=code):
                    (fixture / "result").write_text(json.dumps([output, code]))
                    result = subprocess.run(["bash", ROOT / "tools/w6/copilot-runtime-probe.sh", DIGEST],
                                            env=env, text=True, capture_output=True)
                    self.assertEqual(result.returncode == 0, passed, result.stderr)
                    args, names = json.loads((fixture / "invocation").read_text())
                    self.assertEqual(args[-2:], [DIGEST, "--copilot-runtime-probe"])
                    self.assertEqual(args[args.index("--network") + 1], "none")
                    self.assertEqual(args[args.index("--user") + 1], "1000:1000")
                    self.assertEqual({args[i + 1] for i, flag in enumerate(args) if flag == "--env"},
                                     {"HOME=/scratch", "TMPDIR=/scratch"})
                    self.assertFalse({"--mount", "-v", "--env-file"}.intersection(args))
                    self.assertFalse({"GH_TOKEN", "GITHUB_TOKEN", "HTTPS_PROXY"}.intersection(names))
                    self.assertNotIn("private-fixture-diagnostic", result.stdout + result.stderr)

    def test_w5_reports_only_declared_cases_and_requires_the_exact_inventory(self):
        names = ["synthetic first case", "synthetic second case"]
        command = [sys.executable, "-B", ROOT / "tools/w5-fixtures/check-tap.py", *names]
        passed = "ok 1 - synthetic first case\nok 2 - synthetic second case\n# pass 2\n# fail 0\n# skipped 0\n"
        def verify(tap, success, diagnostics=""):
            result = subprocess.run(command, input=tap, capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, success)
            self.assertEqual(result.stdout, "")
            self.assertEqual(result.stderr, diagnostics)
        verify(passed, True)
        verify(passed.replace("ok 2", "not ok 2") +
               "  error: private-fixture@example.test\n  stack: /private/test.mjs:5:7\n"
               "not ok 3 - https://private.invalid/?key=secret\n", False,
               "W5 failed case: synthetic second case\n")
        verify(passed.replace("synthetic second case", "synthetic second case # SKIP private-fixture"), False,
               "W5 required case did not pass: synthetic second case\n")
        for invalid in [passed + "ok 3 - private-fixture\n", passed + "ok 3 - synthetic first case\n",
                        passed.replace("# pass 2", "# pass 1"), passed.replace("# skipped 0", "# skipped 1"),
                        passed.replace("# fail 0\n", "")]:
            verify(invalid, False)

    def test_w5_checkpoint_only_reports_a_fixed_marker_for_the_failed_workspace(self):
        workspace = "floating meal chat moves and resizes without changing the signed conversation"
        marker = "# W5 workspace checkpoint: resize-handle\n"
        command = [sys.executable, "-B", ROOT / "tools/w5-fixtures/check-tap.py", workspace, "another case"]
        details = "  ---\n  error: private@example.test\n    # W5 workspace checkpoint: signed-preview\n  ...\n"
        passed = f"ok 1 - {workspace}\n{details}{marker}ok 2 - another case\n# pass 2\n# fail 0\n# skipped 0\n"
        for tap, status, expected in [
            (passed, 0, ""),
            (passed.replace("ok 1", "not ok 1"), 1, f"W5 failed case: {workspace}\nW5 workspace checkpoint: resize-handle\n"),
            (passed.replace("ok 2", "not ok 2") + marker, 1, "W5 failed case: another case\n"),
            (passed.replace("ok 1", "not ok 1").replace(marker, "# W5 workspace checkpoint: resize-handle private-token\n") + marker,
             1, f"W5 failed case: {workspace}\n"),
        ]:
            result = subprocess.run(command, input=tap, capture_output=True, text=True)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (status, "", expected))

    def test_manual_checkpoint_is_case_scoped_exact_and_never_echoes_private_diagnostics(self):
        manual = "Manual launches the shared meal chat and reviews a complete description before Apply and Log"
        workspace = "floating meal chat moves and resizes without changing the signed conversation"
        command = [sys.executable, "-B", ROOT / "tools/w5-fixtures/check-tap.py", manual, workspace]
        marker = "# W5 manual checkpoint: invalidate-offer\n"
        details = f"  ---\n  error: private@example.test\n{marker}  ...\n"
        failed = f"W5 failed case: {manual}\n"
        for marker_after, expected in [
                (marker, "W5 manual checkpoint: invalidate-offer\n"),
                (marker.rstrip() + " private-input\n", ""),
                ("# W5 workspace checkpoint: resize-handle\n", ""),
                ("# Subtest: another case\n" + marker, "")]:
            tap = (f"not ok 1 - {manual}\n{details}{marker_after}ok 2 - {workspace}\n{details}{marker}"
                   f"# pass 1\n# fail 1\n# skipped 0\n{marker}")
            result = subprocess.run(command, input=tap, capture_output=True, text=True)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (1, "", failed + expected))

    def test_browser_failure_diagnostics_only_emit_allowlisted_fields(self):
        with tempfile.TemporaryDirectory(prefix="w6-logs-", dir=ROOT) as directory:
            tap, app = (Path(directory) / name for name in ("tap.log", "app.log"))
            tap.write_text("""TAP version 13
not ok 1 - the private browser diary drafts, logs, corrects and deletes against the real API
  ---
  error: Mailpit did not receive the synthetic email fixture@example.test
  actual: hidden-fixture-password
  stack: |-
    at getMailCode (file:///private/runner-path/apps/client/test/e2e-helpers.mjs:59:10)
    at suite (/private/runner-path/apps/client/test/diary.test.mjs:30:45)
    at hidden-fixture-password (/private/raw-payload.mjs:123456:1)
  ...
not ok 2 - the mounted Account shows the private GitHub approval, cancel, connect, and disconnect states
  ---
  error: TEST-CODE private fixture description
  ...
not ok 3 - fixture@example.test hidden-fixture-password
""")
            app.write_text("warn: NomNomCam.Api.Identity.SmtpIdentityMail[0]\n"
                           "      NomNomCam email delivery failed.\n"
                           "      private app data fixture@example.test 123456 hidden-fixture-password\n")
            result = subprocess.run([sys.executable, "-B", ROOT / "tools/w6/diagnostics.py", tap, app],
                                    text=True, capture_output=True, check=True)
            self.assertEqual(result.stdout.splitlines(), [
                "W6 browser failure: test=private-diary phase=mail-delivery-wait "
                "source=e2e-helpers.mjs:59:10,diary.test.mjs:30:45",
                "W6 browser failure: test=account-connector phase=assertion source=unavailable",
                "W6 SMTP warning: delivery-failed",
            ])
            self.assertEqual(result.stderr, "")

    def test_tls_proxy_preserves_mount_host_origin_and_replaces_the_forwarding_chain(self):
        class Backend(BaseHTTPRequestHandler):
            def do_POST(self):
                result = json.dumps({
                    "path": self.path, "host": self.headers.get("Host"), "origin": self.headers.get("Origin"),
                    "peer": self.headers.get_all("X-Forwarded-For"), "scheme": self.headers.get_all("X-Forwarded-Proto"),
                    "unexpected": [name for name in self.headers if name.lower() in (
                        "x-forwarded-host", "x-forwarded-prefix", "x-real-ip", "forwarded")],
                    "body": self.rfile.read(int(self.headers["Content-Length"])).decode(),
                }).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(result)

            def log_message(self, *_):
                pass

        with tempfile.TemporaryDirectory(prefix="w6-tls-", dir=ROOT) as directory, HTTPServer(("127.0.0.1", 0), Backend) as backend:
            scratch = Path(directory)
            cert, key = scratch / "leaf.crt", scratch / "leaf.key"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                            "-subj", "/CN=release-test", "-addext", "subjectAltName=IP:127.0.0.1",
                            "-out", cert, "-keyout", key], capture_output=True, check=True)
            thread = threading.Thread(target=backend.serve_forever)
            thread.start()
            try:
                with subprocess.Popen(["node", ROOT / "tools/w6/https-proxy.mjs", cert, key,
                                       f"http://127.0.0.1:{backend.server_port}", "127.0.0.1", "0"],
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as proxy:
                    try:
                        self.assertTrue(select.select([proxy.stdout], [], [], 5)[0], "the proxy must bind its TLS listener")
                        port = int(proxy.stdout.readline())
                        with self.assertRaises(ssl.SSLCertVerificationError):
                            with_untrusted = http.client.HTTPSConnection("127.0.0.1", port, timeout=5)
                            with_untrusted.connect()
                        trusted = http.client.HTTPSConnection("127.0.0.1", port, timeout=5,
                                                             context=ssl.create_default_context(cafile=str(cert)))
                        try:
                            path = "/nomnomcam/api/v1/check?preserve=%2f&item=2"
                            origin = "https://different-origin.example.test"
                            trusted.request("POST", path, "fixture", {
                                "Origin": origin, "X-Forwarded-Proto": "http, http", "X-Forwarded-For": "203.0.113.1, 203.0.113.2",
                                "X-Forwarded-Host": "foreign", "X-Forwarded-Prefix": "/foreign", "X-Real-IP": "203.0.113.1",
                                "Forwarded": "for=203.0.113.1",
                            })
                            response = trusted.getresponse()
                            self.assertEqual(response.status, 200)
                            self.assertEqual(json.load(response), {
                                "path": path, "host": f"127.0.0.1:{port}", "origin": origin, "peer": ["127.0.0.1"],
                                "scheme": ["https"], "unexpected": [], "body": "fixture",
                            })
                            trusted.request("POST", path, "fixture", {"Host": "foreign.example.test"})
                            self.assertEqual(trusted.getresponse().status, 400)
                        finally:
                            trusted.close()
                    finally:
                        proxy.terminate()
                        proxy.wait(timeout=5)
            finally:
                backend.shutdown()
                thread.join()

    def test_ledger_rejects_stale_future_or_pre_snapshot_deletion(self):
        now = 2 * STORAGE["DAY_MS"]
        identifier = "f109472a-5ff7-4e16-9f4b-19727df9ae69"
        with tempfile.TemporaryDirectory(prefix="w6-ledger-", dir=ROOT) as directory:
            ledger = Path(directory) / "fixture.json"

            def save(exported, deleted):
                ledger.write_text(json.dumps({"version": 1, "exportedAtUnixMs": exported,
                                              "deletions": [{"accountId": identifier, "deletedAtUnixMs": deleted}]}))

            save(now, now - 1)
            self.assertEqual(STORAGE["fresh_ledger"](ledger, now - 2, now), (identifier, now - 1))
            for exported, deleted, snapshot in [
                (now - STORAGE["DAY_MS"], now - STORAGE["DAY_MS"], now - STORAGE["DAY_MS"]),
                (now + 1, now, now - 2),
                (now, now - 3, now - 2),
            ]:
                with self.subTest(exported=exported, deleted=deleted):
                    save(exported, deleted)
                    with self.assertRaises(STORAGE["GateError"]):
                        STORAGE["fresh_ledger"](ledger, snapshot, now)


class PublicationTests(unittest.TestCase):
    def test_latest_moves_only_after_the_authenticated_digest_pull(self):
        refs = {"latest": "sha256:" + "b" * 64}
        writes = []
        verified = False

        def verify_pull():
            nonlocal verified
            self.assertEqual([refs.get(ref) for ref in (VERSION_TAG, COMMIT_TAG, DIGEST)], [DIGEST] * 3)
            verified = True

        def put(tag):
            if tag == "latest":
                self.assertTrue(verified)
            writes.append(tag)
            refs[tag] = refs[DIGEST] = DIGEST

        with self.assertRaisesRegex(RuntimeError, "wrong image ID"):
            PUBLISH["publish_release"]((VERSION_TAG, COMMIT_TAG), DIGEST, refs.get, put,
                                       Mock(side_effect=RuntimeError("wrong image ID")))
        self.assertEqual(writes, [VERSION_TAG, COMMIT_TAG])
        self.assertNotEqual(refs["latest"], DIGEST)

        PUBLISH["publish_release"]((VERSION_TAG, COMMIT_TAG), DIGEST, refs.get, put, verify_pull)
        self.assertEqual(writes, [VERSION_TAG, COMMIT_TAG, "latest"])
        self.assertEqual(refs["latest"], DIGEST)

        refs["latest"] = None
        with self.assertRaisesRegex(RuntimeError, "latest does not resolve to the tested manifest"):
            PUBLISH["publish_release"]((VERSION_TAG, COMMIT_TAG), DIGEST, refs.get, Mock(), verify_pull)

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
