"""Publish the already-qualified OCI layout without rebuilding or retagging existing bytes."""

import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REGISTRY = "ghcr.io"
NAME = "long2know/nomnomcam"
IMAGE = f"{REGISTRY}/{NAME}"
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
MANIFEST_TYPES = ", ".join((
    OCI_MANIFEST, "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
))
DIGEST = r"sha256:[0-9a-f]{64}"
VERSION = r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def registry_request(url, headers):
    opener = urllib.request.build_opener(NoRedirect)
    return opener.open(urllib.request.Request(url, headers=headers), timeout=30)


def sha256(body):
    return f"sha256:{hashlib.sha256(body).hexdigest()}"


def registry_token(actor, password):
    query = urllib.parse.urlencode({"service": REGISTRY, "scope": f"repository:{NAME}:pull,push"})
    credentials = base64.b64encode(f"{actor}:{password}".encode()).decode("ascii")
    with registry_request(f"https://{REGISTRY}/token?{query}", {"Authorization": f"Basic {credentials}"}) as response:
        token = json.load(response)["token"]
    if not isinstance(token, str) or not token or any(char.isspace() for char in token):
        raise RuntimeError("GHCR did not return a registry token.")
    return token


def lookup(reference, token):
    url = f"https://{REGISTRY}/v2/{NAME}/manifests/{reference}"
    try:
        with registry_request(url, {"Authorization": f"Bearer {token}", "Accept": MANIFEST_TYPES}) as response:
            digest = sha256(response.read())
            if digest != response.headers.get("Docker-Content-Digest"):
                raise RuntimeError(f"GHCR manifest content does not match the digest header for {reference}.")
            return digest
    except urllib.error.HTTPError as error:
        with error:
            if error.code == 404:
                try:
                    errors = {item["code"] for item in json.load(error)["errors"]}
                except (KeyError, TypeError, ValueError):
                    errors = set()
                if errors and errors <= {"MANIFEST_UNKNOWN", "NAME_UNKNOWN"}:
                    return None
        raise RuntimeError(f"Could not verify GHCR reference {reference} (HTTP {error.code}).") from None


def publish_immutable(tags, digest, get, put):
    def absent(tag):
        current = get(tag)
        if current not in (digest, None):
            raise RuntimeError(f"{IMAGE}:{tag} already points to {current}; refusing to overwrite it.")
        return current is None

    for tag in tags:
        absent(tag)
    for tag in tags:
        if absent(tag):
            put(tag)
    for reference in (*tags, digest):
        if get(reference) != digest:
            raise RuntimeError(f"GHCR reference {reference} does not resolve to the tested manifest.")


def publish_release(tags, digest, get, put, verify_authenticated_pull):
    publish_immutable(tags, digest, get, put)
    verify_authenticated_pull()
    if get("latest") != digest:
        put("latest")
    if get("latest") != digest:
        raise RuntimeError("GHCR latest does not resolve to the tested manifest.")


def docker_client(config):
    config.mkdir(mode=0o700)
    # An explicit empty registry entry prevents default credential-helper discovery.
    config_file = config / "config.json"
    config_file.touch(mode=0o600)
    config_file.write_text(json.dumps({"auths": {REGISTRY: {}}}))
    return ["docker", "--config", str(config)]


def confirm_id(client, reference, image_id):
    actual = subprocess.check_output(client + ["image", "inspect", "--format", "{{.Id}}", reference], text=True)
    if actual.strip() != image_id:
        raise RuntimeError("The pulled image ID differs from the tested image.")


def publish(layout, digest, image_id, version, revision):
    if not (len(version) <= 128 and re.fullmatch(VERSION, version) and re.fullmatch(r"[0-9a-f]{40}", revision)
            and re.fullmatch(DIGEST, digest) and re.fullmatch(DIGEST, image_id)):
        raise RuntimeError("Invalid release metadata.")
    source = f"oci:{layout}"
    raw = subprocess.check_output(["skopeo", "inspect", "--raw", source])
    manifest = json.loads(raw)
    if (sha256(raw) != digest or manifest.get("mediaType") != OCI_MANIFEST
            or manifest["config"]["digest"] != image_id):
        raise RuntimeError("The downloaded artifact does not match the qualified OCI manifest and image ID.")

    actor, password = os.environ["GITHUB_ACTOR"], os.environ.pop("GITHUB_TOKEN")
    token = registry_token(actor, password)
    tags = (version, f"sha-{revision}")
    reference = f"{IMAGE}@{digest}"
    pull = ["pull", "--quiet", "--platform=linux/amd64", reference]
    with tempfile.TemporaryDirectory(prefix="registry-", dir=layout.parent) as scratch:
        auth = Path(scratch) / "authenticated"
        authenticated = docker_client(auth)
        subprocess.run(authenticated + ["login", REGISTRY, "-u", actor, "--password-stdin"],
                       input=password, text=True, stdout=sys.stderr, check=True)

        def push(tag):
            subprocess.run(["skopeo", "copy", "--quiet", "--preserve-digests",
                            "--dest-authfile", str(auth / "config.json"), source, f"docker://{IMAGE}:{tag}"], check=True)

        def verify_authenticated_pull():
            subprocess.run(authenticated + pull, stdout=sys.stderr, check=True)
            confirm_id(authenticated, reference, image_id)

        publish_release(tags, digest, lambda ref: lookup(ref, token), push, verify_authenticated_pull)

        anonymous = docker_client(Path(scratch) / "anonymous")
        result = subprocess.run(anonymous + pull, capture_output=True, text=True)
        if result.returncode == 0:
            confirm_id(anonymous, reference, image_id)
            anonymous_result = "verified (public pull)"
        elif re.search(r"\b(unauthorized|denied|authentication required|401|403)\b", result.stderr, re.IGNORECASE):
            anonymous_result = "denied (requires package access)"
        else:
            anonymous_result = "inconclusive (anonymous pull failed without a clear access denial)"

    print(f"Manifest: `{reference}`")
    print(f"Tags: `{IMAGE}:{tags[0]}`, `{IMAGE}:{tags[1]}`")
    print(f"Verified moving alias: `{IMAGE}:latest`")
    print(f"Tested/pulled image ID: `{image_id}`")
    print("Authenticated pull (workflow token): verified")
    print(f"Anonymous pull: {anonymous_result}")


if __name__ == "__main__":
    try:
        publish(Path(sys.argv[1]), *sys.argv[2:])
    except (RuntimeError, urllib.error.URLError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
