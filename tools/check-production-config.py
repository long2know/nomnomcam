"""Check rendered production Compose configuration and its host mounts before startup."""

import base64
import binascii
import ipaddress
import json
import re
import stat
import sys
from pathlib import Path

IMAGE = r"ghcr\.io/long2know/nomnomcam@sha256:[0-9a-f]{64}"
PROXY = "NomNomCam__TrustedProxies__0"
SMTP = "NomNomCam__Identity__Smtp__"
KEY_FILE = "/run/nomnomcam/identity.key"
PASSWORD_FILE = "/run/nomnomcam/smtp.password"
OWNER = (1654, 1654)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def host_mount(service, target, read_only):
    mounts = [mount for mount in service["volumes"] if mount["target"] == target]
    require(len(mounts) == 1, f"Expected exactly one bind for {target}.")
    mount = mounts[0]
    # Compose v2 can omit an explicit false from its normalized bind options.
    bind = mount.get("bind", {})
    require(mount.get("type") == "bind" and mount.get("read_only", False) is read_only
            and isinstance(bind, dict) and bind.get("create_host_path", False) is False,
            f"{target} must use a precreated {'read-only' if read_only else 'writable'} bind.")
    source = Path(mount["source"])
    try:
        require(source.is_absolute() and source.resolve(strict=True) == source,
                f"{target} must use an absolute, non-symlink path.")
    except OSError:
        raise ValueError(f"Precreate the host path for {target} before startup.") from None
    return source


def check_permissions(path, kind, modes, target):
    info = path.stat()
    require(kind(info.st_mode) and (info.st_uid, info.st_gid) == OWNER
            and stat.S_IMODE(info.st_mode) in modes, f"Incorrect file type, UID/GID or mode for {target}.")
    return info


def check(config):
    service = config["services"]["nomnomcam"]
    env = service["environment"]
    require(re.fullmatch(IMAGE, service["image"]) and "build" not in service,
            "Use the published NomNomCam image with a full lowercase sha256 digest, never a tag or build.")
    require(service["user"] == "1654:1654", "NomNomCam must run as UID/GID 1654:1654.")
    require([name for name in env if name.casefold().startswith("nomnomcam__trustedproxies__")] == [PROXY]
            and "%" not in env[PROXY], "Configure exactly one literal proxy IP.")
    try:
        address = ipaddress.ip_address(env[PROXY])
    except ValueError:
        raise ValueError("Configure exactly one literal proxy IP.") from None
    require(not (address.is_unspecified or address.is_multicast), "Configure a unicast proxy IP.")
    require("nomnomcam__identity__allowloopbackhttp" not in {name.casefold() for name in env},
            "Do not enable the development HTTP identity setting in production.")
    require(env[SMTP + "EnableStartTls"] == "true", "The production SMTP relay requires STARTTLS.")
    port = env[SMTP + "Port"]
    require(re.fullmatch(r"[0-9]{1,5}", port) and 1 <= int(port) <= 65535, "Invalid SMTP port.")
    require(re.fullmatch(r"[a-zA-Z0-9.:-]+", env[SMTP + "Host"]), "Use a relay hostname or IP, not a URL.")
    require(re.fullmatch(r"[^<>()\"@,;:\s]+@[a-zA-Z0-9.-]+", env[SMTP + "From"]), "Use a bare SMTP sender address.")
    require(env["NomNomCam__DataDirectory"] == "/data" and env["NomNomCam__Identity__KeyFile"] == KEY_FILE,
            "Use the production data and identity mounts.")
    data = host_mount(service, "/data", False)
    require(data.parts[-2:] == ("nomnomcam", "data"), "Use ${DOCKER_DATA}/nomnomcam/data.")
    check_permissions(data, stat.S_ISDIR, {0o700}, "/data")
    keys = data / "keys"
    require(not keys.is_symlink() and keys.is_dir(), "Precreate /data/keys as a private directory, not a symlink.")
    check_permissions(keys, stat.S_ISDIR, {0o700}, "/data/keys")
    key = host_mount(service, KEY_FILE, True)
    require(key == data.parent / "secrets" / "identity.key", "Use the installation's separate identity key file.")
    info = check_permissions(key, stat.S_ISREG, {0o400, 0o600}, KEY_FILE)
    try:
        valid_key = info.st_size <= 128 and len(base64.b64decode(key.read_bytes().strip(), validate=True)) == 32
    except binascii.Error:
        valid_key = False
    require(valid_key, "The identity key file must contain one base64-encoded 32-byte key.")

    username, password_file = env.get(SMTP + "Username"), env.get(SMTP + "PasswordFile")
    if username is not None or password_file is not None:
        require(username and username.strip() and password_file == PASSWORD_FILE,
                "Authenticated SMTP requires both a username and the mounted password file.")
        password = host_mount(service, PASSWORD_FILE, True)
        require(password == key.with_name("smtp.password"), "Use the installation's separate SMTP password file.")
        check_permissions(password, stat.S_ISREG, {0o400, 0o600}, PASSWORD_FILE)
        require(bool(password.read_text(encoding="utf-8").rstrip("\r\n")), "The SMTP password file is empty.")


if __name__ == "__main__":
    try:
        check(json.load(sys.stdin))
    except (OSError, KeyError, TypeError, UnicodeError, json.JSONDecodeError):
        sys.exit("Could not read the production Compose config or its host mounts.")
    except ValueError as error:
        sys.exit(str(error))
    print("Production Compose config and host mounts passed preflight.")
