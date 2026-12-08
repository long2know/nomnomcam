#!/usr/bin/env python3
"""Reproduce the local CPU retrieval table without retaining source photos."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[2]
MANIFEST = Path(__file__).with_name("manifest.json")
LIMIT = 10 * 1024 * 1024


def fetch(url, digest, target):
    request = Request(url, headers={
        "User-Agent": "NomNomCam public model qualification (https://github.com/long2know/nomnomcam)"
    })
    with urlopen(request, timeout=30) as response:
        content = response.read(LIMIT + 1)
    if len(content) > LIMIT or hashlib.sha256(content).hexdigest() != digest:
        raise ValueError(f"Digest or size mismatch for public benchmark input {target.name}")
    target.write_bytes(content)


def main():
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    scratch = ROOT / "artifacts" / "photo-match-evidence"
    scratch.mkdir(mode=0o700, parents=True, exist_ok=False)
    try:
        shutil.copyfile(MANIFEST, scratch / "manifest.json")
        dataset = manifest["nutrition5k"]
        for capture in dataset["captures"]:
            dish = capture["dish"]
            for key, view, filename in [
                ("overhead", "realsense_overhead", "rgb.png"),
                ("side", "side_angles", "camera_A.h264")
            ]:
                generation, digest = capture[key]
                url = f"{dataset['gcsRoot']}{view}/dish_{dish}/{filename}?generation={generation}"
                target = scratch / f"{dish}-{filename}"
                fetch(url, digest, target)
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-xerror", "-threads", "1",
                "-i", str(target), "-vf", f"select=eq(n\\,{dataset['frame']})", "-frames:v", "1",
                "-threads", "1", str(scratch / f"{dish}-side.png")
            ], check=True)
            target.unlink()
        for record in manifest["commons"]:
            fetch(record["url"], record["sha256"], scratch / record["file"])

        subprocess.run([
            "dotnet", "test", "tests/NomNomCam.Api.Tests/NomNomCam.Api.Tests.csproj", "-c", "Release",
            "--no-restore", "--filter", "FullyQualifiedName~MeasuresPublicCrossCaptureRetrieval",
            "--logger", "console;verbosity=detailed"
        ], cwd=ROOT, env=dict(os.environ, TMPDIR=str(scratch), NOMNOMCAM_PHOTO_BENCHMARK_DIRECTORY=str(scratch)), check=True)
    finally:
        shutil.rmtree(scratch)


if __name__ == "__main__":
    main()
