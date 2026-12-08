#!/usr/bin/env python3
"""Verify paired transport controls and print only the public-fixture observations."""

import argparse
import json
from pathlib import Path
import re


CONTROL = re.compile(r"CONTROL (\w+)/(\w+) status=(\d+) seconds=([\d.]+) calls=(\d+) "
                     r"image=([0-9a-f]{64}) settings=([0-9a-f]{64}) prompt=([0-9a-f]{64})")


def collect(path, arm, ids):
    controls, previews = {}, {}
    with path.open(encoding="utf-8") as lines:
        for line in lines:
            line = line.strip()
            if match := CONTROL.fullmatch(line):
                group, case, status, seconds, calls, image, settings, prompt = match.groups()
                if group != arm or case in controls or status != "200" or calls != "1":
                    raise ValueError(f"{arm}/{case}: wrong arm, repeated, failed or not one call")
                controls[case] = dict(seconds=float(seconds), image=image, settings=settings, prompt=prompt)
            elif line.startswith("PREVIEW "):
                preview = json.loads(line.removeprefix("PREVIEW "))
                if preview["arm"] != arm or preview["id"] in previews:
                    raise ValueError(f"{arm}: wrong or repeated preview")
                previews[preview["id"]] = preview
    if set(controls) != ids or set(previews) != ids:
        raise ValueError(f"{arm}: missing or extra fixture result")
    return {case: {**controls[case], **previews[case]} for case in sorted(ids)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    args = parser.parse_args()
    fixtures = json.loads(Path(__file__).with_name("photo-identification.v1.json").read_text())
    ids = {c["id"] for c in fixtures["cases"]}
    a = collect(args.baseline, "baseline", ids)
    b = collect(args.candidate, "candidate", ids)
    for case in ids:
        if a[case]["image"] != b[case]["image"] or a[case]["prompt"] == b[case]["prompt"]:
            raise ValueError(f"{case}: images differ or prompts are the same")
    if len({r["settings"] for r in [*a.values(), *b.values()]}) != 1 or any(
        len({r["prompt"] for r in arm.values()}) != 1 for arm in [a, b]
    ):
        raise ValueError("provider settings or per-image prompt changed")
    print(json.dumps({"baseline": a, "candidate": b}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
