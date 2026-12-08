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
    parser.add_argument("--challenger", action="store_true", help="compare v2 diagnostic/challenger logs to frozen v1 primary baselines")
    args = parser.parse_args()
    fixtures = json.loads(Path(__file__).with_name("photo-identification.v1.json").read_text())
    ids = {c["id"] for c in fixtures["cases"]}
    if args.challenger:
        original = [json.loads(line) for line in Path(__file__).with_name("photo-identification-observations.jsonl").read_text().splitlines()]
        prior = {case["id"]: case for case in original if case["arm"] == "baseline"}
        diagnostic = collect(args.baseline, "diagnostic", {"B", "C"})
        challenger = collect(args.candidate, "challenger", ids | {"C"})
        if any(prior["B"][key] != diagnostic["B"][key] for key in ["image", "settings", "prompt"]):
            raise ValueError("the new diagnostic B did not reproduce baseline inputs")
        for case, baseline in {**prior, "C": diagnostic["C"]}.items():
            if baseline["image"] != challenger[case]["image"] or baseline["prompt"] == challenger[case]["prompt"]:
                raise ValueError(f"{case}: unpaired image or unchanged prompt")
        all_rows = [*diagnostic.values(), *challenger.values()]
        if (len({row["generation"] for row in all_rows}) != 1 or
                any(len({row[key] for row in arm.values()}) != 1
                    for arm in [diagnostic, challenger] for key in ["format", "settings", "prompt"]) or
                diagnostic["B"]["format"] == challenger["B"]["format"]):
            raise ValueError("generation options changed or format was not the declared intervention")
        print(json.dumps({"diagnostic": diagnostic, "challenger": challenger}, indent=2, ensure_ascii=False))
        return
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
