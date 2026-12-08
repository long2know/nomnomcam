"""Verify top-level W5 TAP results; report only declared cases and fixed workspace checkpoints."""

import re
import sys

WORKSPACE = b"floating meal chat moves and resizes without changing the signed conversation"
WORKSPACE_MARKERS = {
    f"# W5 workspace checkpoint: {stage}".encode(): stage for stage in (
        "fixture", "signed-preview", "payer-picker", "docked-sizes", "turn-icon", "copy-drag-off",
        "copy-page-pan", "copy-keyboard", "float-picker", "notebook-scroll", "move-handle",
        "resize-handle", "tail-resize", "step-and-reset", "select-text", "cancel-consent",
        "clamp-and-minimum", "mobile-dock", "retained-state", "signed-continuation", "copy-provenance",
    )
}


def check(stream, scenarios):
    expected = {name.encode(): name for name in scenarios}
    passed, failed = set(), set()
    invalid = not expected or len(expected) != len(scenarios)
    summaries = {}
    workspace_failed = after_details = False
    workspace_stage = None
    for line in stream:
        line = line.rstrip(b"\r\n")
        result = re.fullmatch(rb"(ok|not ok) [0-9]+ - (.*)", line)
        if result:
            status, name = result.groups()
            workspace_failed = status == b"not ok" and name == WORKSPACE and name in expected
            after_details = False
            if name not in expected or name in passed or name in failed:
                invalid = True
            if name in expected:
                (passed if status == b"ok" else failed).add(name)
        elif line == b"  ...":
            after_details = workspace_failed
        elif after_details and line in WORKSPACE_MARKERS:
            workspace_stage = WORKSPACE_MARKERS[line]
        else:
            if line.startswith((b"# Subtest:", b"1..")):
                workspace_failed = after_details = False
            summary = re.fullmatch(rb"# (pass|fail|skipped) ([0-9]+)", line)
            if summary:
                workspace_failed = after_details = False
                field, count = summary.groups()
                if field in summaries:
                    invalid = True
                summaries[field] = count

    for name in expected:
        if name in failed:
            print(f"W5 failed case: {expected[name]}", file=sys.stderr)
            if name == WORKSPACE and workspace_stage:
                print(f"W5 workspace checkpoint: {workspace_stage}", file=sys.stderr)
        elif name not in passed:
            print(f"W5 required case did not pass: {expected[name]}", file=sys.stderr)
    return not invalid and not failed and passed == expected.keys() and summaries == {
        b"pass": str(len(expected)).encode(), b"fail": b"0", b"skipped": b"0",
    }


if __name__ == "__main__":
    sys.exit(0 if check(sys.stdin.buffer, sys.argv[1:]) else 1)
