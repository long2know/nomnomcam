"""Report fixed W6 failure categories from private TAP and app logs."""

import re
import sys
from pathlib import Path

LABELS = {
    "build base normalizes a path and rejects non-path inputs": "build-base",
    "the exported guest notebook is responsive, keyboard-accessible, and read-only": "guest-browser",
    "the mounted Account shows the private GitHub approval, cancel, connect, and disconnect states": "account-connector",
    "the private browser diary drafts, logs, corrects and deletes against the real API": "private-diary",
}
PHASES = (
    ("mail-delivery-wait", ("Mailpit did not receive the synthetic email",)),
    ("mailbox", ("Mailpit API must be reachable", "email must contain a six-digit code")),
    ("browser-launch", ("browserType.launch:",)),
    ("https-certificate", ("ERR_CERT_", "Unacceptable TLS certificate", "unable to verify the first certificate")),
    ("navigation", ("page.goto:",)),
    ("api-response", ("page.waitForResponse:",)),
)
SMTP = {
    "NomNomCam SMTP configuration is invalid.": "invalid-config",
    "NomNomCam SMTP credentials require TLS, a username, and exactly one password source.": "invalid-credentials-config",
    "NomNomCam SMTP password file is empty or unreadable.": "unreadable-password-file",
    "NomNomCam requires TLS outside the loopback development setup.": "tls-required",
    "NomNomCam email delivery failed.": "delivery-failed",
}
TAP_RESULT = re.compile(r"^(not ok|ok) [0-9]+ - ([^\n]+)$", re.MULTILINE)
SOURCE = re.compile(r"/apps/client/test/((?:web|diary)\.test\.mjs|(?:browser|e2e)-helpers\.mjs)"
                    r":([0-9]{1,4}):([0-9]{1,4})(?=[)\s'\"]|$)")


def report(tap, app):
    results = list(TAP_RESULT.finditer(tap))
    count = 0
    for index, result in enumerate(results):
        label = LABELS.get(result[2])
        if result[1] != "not ok" or label is None:
            continue
        count += 1
        end = results[index + 1].start() if index + 1 < len(results) else len(tap)
        details = tap[result.end():end]
        phase = next((name for name, markers in PHASES if any(marker in details for marker in markers)), "assertion")
        # TAP's stack block is separate from failure messages, which can contain data.
        _, _, stack = details.partition("\n  stack: |-")
        locations = list(dict.fromkeys(f"{match[1]}:{match[2]}:{match[3]}" for match in SOURCE.finditer(stack)))
        print(f"W6 browser failure: test={label} phase={phase} source={','.join(locations[:2]) or 'unavailable'}")
    if not count:
        print("W6 browser failure: test=browser-runner phase=runner-or-missing-result source=unavailable")

    warnings = {SMTP[line.strip()] for line in app.splitlines() if line.strip() in SMTP} if app is not None else set()
    print(f"W6 SMTP warning: {','.join(sorted(warnings)) or ('none-observed' if app is not None else 'log-unavailable')}")


if __name__ == "__main__":
    tap_path, app_path = (Path(arg) for arg in sys.argv[1:])
    report(tap_path.read_text(encoding="utf-8", errors="replace"),
           app_path.read_text(encoding="utf-8", errors="replace") if app_path.is_file() else None)
