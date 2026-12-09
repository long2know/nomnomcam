"""Verify top-level W5 TAP results; report only declared cases and their fixed checkpoints."""

import re
import sys

WORKSPACE = b"floating meal chat moves and resizes without changing the signed conversation"
MANUAL = b"Manual launches the shared meal chat and reviews a complete description before Apply and Log"


def markers(label, stages):
    return {f"# W5 {label} checkpoint: {stage}".encode(): f"W5 {label} checkpoint: {stage}" for stage in stages}


CHECKPOINTS = {
    WORKSPACE: markers("workspace", (
        "fixture", "signed-preview", "payer-picker", "docked-sizes", "turn-icon", "copy-drag-off",
        "copy-page-pan", "copy-keyboard", "float-picker", "notebook-scroll", "move-handle",
        "resize-handle", "tail-resize", "step-and-reset", "select-text", "cancel-consent",
        "clamp-and-minimum", "mobile-dock", "retained-state", "signed-continuation", "copy-provenance",
    )),
    MANUAL: markers("manual", (
        "fixture", "manual-fields", "desktop-launch", "return-focus", "initial-consent", "phone-launch",
        "initial-send", "initial-review", "adopt-sibling", "restore-sibling", "invalidate-offer",
        "venue-preview", "compound-review", "replace-venue", "clear-venue", "dismiss-venue",
        "portion-review", "signed-apply", "unsaved-cancel", "restore-fields", "confirm", "confirmed-estimates", "teardown",
    )),
}


def check(stream, scenarios):
    expected = {name.encode(): name for name in scenarios}
    passed, failed = set(), set()
    invalid = not expected or len(expected) != len(scenarios)
    summaries = {}
    active_case = None
    after_details = False
    stages = {}
    for line in stream:
        line = line.rstrip(b"\r\n")
        result = re.fullmatch(rb"(ok|not ok) [0-9]+ - (.*)", line)
        if result:
            status, name = result.groups()
            active_case = name if status == b"not ok" and name in expected and name in CHECKPOINTS else None
            after_details = False
            if name not in expected or name in passed or name in failed:
                invalid = True
            if name in expected:
                (passed if status == b"ok" else failed).add(name)
        elif line == b"  ...":
            after_details = active_case is not None
        elif after_details and line in CHECKPOINTS[active_case]:
            stages[active_case] = CHECKPOINTS[active_case][line]
        else:
            if line.startswith((b"# Subtest:", b"1..")):
                active_case, after_details = None, False
            summary = re.fullmatch(rb"# (pass|fail|skipped) ([0-9]+)", line)
            if summary:
                active_case, after_details = None, False
                field, count = summary.groups()
                if field in summaries:
                    invalid = True
                summaries[field] = count

    for name in expected:
        if name in failed:
            print(f"W5 failed case: {expected[name]}", file=sys.stderr)
            if name in stages:
                print(stages[name], file=sys.stderr)
        elif name not in passed:
            print(f"W5 required case did not pass: {expected[name]}", file=sys.stderr)
    return not invalid and not failed and passed == expected.keys() and summaries == {
        b"pass": str(len(expected)).encode(), b"fail": b"0", b"skipped": b"0",
    }


if __name__ == "__main__":
    sys.exit(0 if check(sys.stdin.buffer, sys.argv[1:]) else 1)
