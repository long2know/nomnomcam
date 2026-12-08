"""Check rendered production Compose configuration and its host mounts before startup."""

import json
import re
import stat
import sys
import uuid
from pathlib import Path

IMAGE = r"ghcr\.io/long2know/nomnomcam(?::(?:latest|v[0-9]+\.[0-9]+\.[0-9]+|sha-[0-9a-f]{40})|@sha256:[0-9a-f]{64})"
SMTP = "NomNomCam__Smtp__"
PASSWORD_FILE = "/run/nomnomcam/smtp.password"
RESEARCH = "NomNomCam__FoodResearch__Google__"
RESEARCH_KEY = "/run/nomnomcam/google-food.key"
NOTEBOOK = "NomNomCam__Copilot__Notebook__"
NOTEBOOK_TOKEN = "/run/secrets/nomnomcam-copilot-token"
NOTEBOOK_KEY = "/run/secrets/nomnomcam-copilot-app-key"
ALL_VERIFIED = "all_verified_accounts"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def host_mount(service, target, read_only, label=None):
    label = label or target
    mounts = [mount for mount in service["volumes"] if mount["target"] == target]
    require(len(mounts) == 1, f"Expected exactly one bind for {label}.")
    mount = mounts[0]
    # Compose v2 can omit an explicit false from its normalized bind options.
    bind = mount.get("bind", {})
    require(mount.get("type") == "bind" and mount.get("read_only", False) is read_only
            and isinstance(bind, dict) and bind.get("create_host_path", False) is False,
            f"{label} must use a precreated {'read-only' if read_only else 'writable'} bind.")
    source = Path(mount["source"])
    try:
        require(source.is_absolute() and source.resolve(strict=True) == source,
                f"{label} must use an absolute, non-symlink path.")
    except OSError:
        raise ValueError(f"Precreate the host path for {label} before startup.") from None
    return source


def check_permissions(path, kind, modes, target, owner):
    info = path.stat()
    require(not path.is_symlink() and kind(info.st_mode) and (info.st_uid, info.st_gid) == owner
            and stat.S_IMODE(info.st_mode) in modes, f"Incorrect file type, UID/GID or mode for {target}.")


def check_type(path, kind, target, *, optional=False):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        if optional:
            return
        raise
    require(kind(mode), f"Incorrect file type for {target}; symbolic links are not allowed.")


def notebook_mount(env):
    names = [name for name in env if name.casefold().startswith(NOTEBOOK.casefold())]
    require(len({name.casefold() for name in names}) == len(names), "Remove ambiguous duplicate Notebook Copilot settings.")
    settings = {name[len(NOTEBOOK):]: env[name] for name in names}
    mode = settings.pop("Mode", "disabled")
    require(not any(name.upper().startswith(("GH_", "GITHUB_", "COPILOT_")) and
                    (name != "COPILOT_TELEMETRY_DISABLED" or env[name] != "true") for name in env),
            "Do not forward ambient GitHub credentials, providers or endpoints.")
    if mode == "disabled":
        require(not settings, "Remove unused Notebook Copilot settings and mounts when disabled.")
        return None
    require(mode in {"operator_personal", "organization"}, "Unknown Notebook Copilot mode.")
    audience = settings.pop("Audience", "allowlist")
    if audience == ALL_VERIFIED:
        require(mode == "organization" and "AccountIds" not in settings,
                "The all-verified audience requires organization funding and no AccountIds setting.")
    else:
        require(audience == "allowlist", "Unknown or conflicting Notebook Copilot audience. Global funding requires no AccountIds setting or list variable.")
        raw_ids = settings.pop("AccountIds", "")
        require(isinstance(raw_ids, str) and 0 < len(raw_ids) <= 5000,
                "The default Notebook Copilot audience requires a nonempty allowlist.")
        ids = [part.strip().lower() for part in raw_ids.split(",")]
        require(1 <= len(ids) <= 128 and len(set(ids)) == len(ids) and
                all(re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", member) and uuid.UUID(member).int for member in ids),
                "Notebook Copilot requires a nonempty allowlist of distinct verified account IDs.")
    if mode == "operator_personal":
        require(len(ids) == 1 and settings == {"TokenFile": NOTEBOOK_TOKEN},
                "Operator personal credentials require exactly one account and only the dedicated token mount.")
        return NOTEBOOK_TOKEN, "copilot.token", audience
    require(set(settings) == {"PrivateKeyFile", "AppId", "InstallationId"} and settings["PrivateKeyFile"] == NOTEBOOK_KEY and
            all(re.fullmatch(r"[1-9][0-9]{0,18}", settings[k]) and int(settings[k]) <= 2**63 - 1
                for k in ("AppId", "InstallationId")), "Use only the organization app key mount and valid app/installation IDs.")
    return NOTEBOOK_KEY, "copilot-app.pem", audience


def check(config):
    service = config["services"]["nomnomcam"]
    env = service["environment"]
    require(re.fullmatch(IMAGE, service["image"]) and "build" not in service and service["platform"] == "linux/amd64",
            "Use the published linux/amd64 NomNomCam image with latest, an immutable release tag, or a full sha256 digest.")
    user = re.fullmatch(r"([1-9][0-9]{0,9}):([1-9][0-9]{0,9})", service["user"])
    require(user, "NomNomCam requires numeric non-root UID and GID.")
    owner = tuple(map(int, user.groups()))
    require(max(owner) <= 4294967294, "Invalid NomNomCam UID/GID.")
    require(env["NomNomCam__BehindHttpsProxy"] == "true" and not any(
        name.casefold().startswith(("nomnomcam__trustedproxies", "nomnomcam__identity__")) for name in env),
        "Use only the private HTTPS proxy mode and generated identity key in production.")
    toggles = (env["NomNomCam__Accounts__Enabled"], env[SMTP + "Enabled"])
    require(all(value.casefold() in {"true", "false"} for value in toggles), "Accounts and SMTP flags must be booleans.")
    username, password = env[SMTP + "Username"], env[SMTP + "Password"]
    password_file = env.get(SMTP + "PasswordFile")
    if toggles[1].casefold() == "true":
        port = env[SMTP + "Port"]
        require(env[SMTP + "Security"].casefold() in {"starttls", "tls"}, "The production SMTP relay requires STARTTLS or TLS.")
        require(re.fullmatch(r"[0-9]{1,5}", port) and 1 <= int(port) <= 65535, "Invalid SMTP port.")
        require(re.fullmatch(r"[a-zA-Z0-9.:-]+", env[SMTP + "Host"]), "Use a relay hostname or IP, not a URL.")
        require(re.fullmatch(r"[^<>()\"@,;:\s]+@[a-zA-Z0-9.-]+", env[SMTP + "From"]), "Use a bare SMTP sender address.")
        require(bool(username) == bool(password or password_file), "Authenticated SMTP requires a username and password.")
    require(env["NomNomCam__DataDirectory"] == "/data", "Use the production data bind.")
    research = env.get(RESEARCH + "Enabled", "false").casefold()
    require(research in {"true", "false"}, "Google food research enablement must be a boolean.")
    notebook = notebook_mount(env)
    require(len(service["volumes"]) == 1 + bool(password_file) + (research == "true") + bool(notebook),
            "Use one private data bind, plus only the specifically enabled secret files.")
    data = host_mount(service, "/data", False)
    require(data.parts[-2:] == ("nomnomcam", "data"), "Use ${DOCKER_DATA}/nomnomcam/data.")
    # Only the app running as the configured container user can verify effective access.
    check_type(data, stat.S_ISDIR, "/data")
    check_type(data / "keys", stat.S_ISDIR, "/data/keys", optional=True)
    check_type(data / "identity.lookup.v1", stat.S_ISREG, "/data/identity.lookup.v1", optional=True)
    if notebook:
        target, filename, audience = notebook
        path = host_mount(service, target, True, "Notebook Copilot secret")
        require(path == data.parent / "secrets" / filename, "Keep Notebook Copilot secrets separate from diary backups.")
        check_permissions(path, stat.S_ISREG, {0o400}, "Notebook Copilot secret", owner)
        require(0 < path.stat().st_size <= 16384, "The Notebook Copilot secret has an invalid size.")
    if password_file is not None:
        require(password_file == PASSWORD_FILE and username.strip() and not password,
                "Use the mounted SMTP password file with a username and no environment password.")
        path = host_mount(service, PASSWORD_FILE, True)
        require(path == data.parent / "secrets" / "smtp.password", "Use the installation's separate SMTP password file.")
        check_permissions(path, stat.S_ISREG, {0o400, 0o600}, PASSWORD_FILE, owner)
        require(bool(path.read_text(encoding="utf-8").rstrip("\r\n")), "The SMTP password file is empty.")
    if research == "true":
        require(env.get(RESEARCH + "Model") in {"gemini-3.1-flash-lite", "gemini-2.5-flash-lite"} and
                env.get(RESEARCH + "ApiKeyFile") == RESEARCH_KEY and RESEARCH + "ApiKey" not in env,
                "Choose a supported food research model and a mounted key file, not an environment credential.")
        path = host_mount(service, RESEARCH_KEY, True)
        require(path == data.parent / "secrets" / "google-food.key", "Keep the food research key separate from diary backups.")
        check_permissions(path, stat.S_ISREG, {0o400, 0o600}, RESEARCH_KEY, owner)
        require(16 <= path.stat().st_size <= 256, "The food research key file has an invalid size.")
    if notebook and audience == ALL_VERIFIED:
        print("Billing warning: every verified signed-in account, including future public signups, can spend the organization's Copilot credits.",
              file=sys.stderr)


if __name__ == "__main__":
    try:
        check(json.load(sys.stdin))
    except (OSError, KeyError, TypeError, UnicodeError, json.JSONDecodeError):
        sys.exit("Could not read the production Compose config or its host mounts.")
    except ValueError as error:
        sys.exit(str(error))
    print("Production Compose config and host mounts passed preflight.")
