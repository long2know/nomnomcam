"""Verify top-level W5 TAP results. Only names supplied by the release gate may be printed."""

import re
import sys


def check(stream, scenarios):
    expected = {name.encode(): name for name in scenarios}
    passed, failed = set(), set()
    invalid = not expected or len(expected) != len(scenarios)
    summaries = {}
    for line in stream:
        line = line.rstrip(b"\r\n")
        result = re.fullmatch(rb"(ok|not ok) [0-9]+ - (.*)", line)
        if result:
            status, name = result.groups()
            if name not in expected or name in passed or name in failed:
                invalid = True
            if name in expected:
                (passed if status == b"ok" else failed).add(name)
        else:
            summary = re.fullmatch(rb"# (pass|fail|skipped) ([0-9]+)", line)
            if summary:
                field, count = summary.groups()
                if field in summaries:
                    invalid = True
                summaries[field] = count

    for name in expected:
        if name in failed:
            print(f"W5 failed case: {expected[name]}", file=sys.stderr)
        elif name not in passed:
            print(f"W5 required case did not pass: {expected[name]}", file=sys.stderr)
    return not invalid and not failed and passed == expected.keys() and summaries == {
        b"pass": str(len(expected)).encode(), b"fail": b"0", b"skipped": b"0",
    }


if __name__ == "__main__":
    sys.exit(0 if check(sys.stdin.buffer, sys.argv[1:]) else 1)
