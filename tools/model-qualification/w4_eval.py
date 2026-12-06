#!/usr/bin/env python3
"""Attempt the frozen holdout once against an isolated W4 mount and Mailpit."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import http.client
from http.cookies import SimpleCookie
import json
from pathlib import Path
import re
import sys
import time
import unicodedata
from uuid import uuid4

from fixtures import MANIFEST_PATH, load_manifest
from score import unique_keys


MODEL = "qwen3-vl:2b-instruct"
DIGEST = "afc393e3572c07db0bc84aa460d928a16c75f3fbb9ca9e0dccc4fbd2dafb573e"
OLLAMA_VERSION = "0.40.19"
APP_REVISION = "cd90227b433470edaa41d33bbd76235284ee1221"
APP_TREE = "9ef3287b1f4883ba738bd75ea7349047a9a31d07"
OPENAPI_SHA = "82aece2c5ba62c7cb7754a02c2238eab85734994739111bbf7dd25db3d8756e4"
MANIFEST_SHA = "4508c07ef1488463bdb590f5a08e420cfa63230eec114c85bb6317fc2d265196"
API = "/nomnomcam/api/v1"
PACE_SECONDS = 21
NUTRITION = {"kcal": "kcalMilli", "fat_g": "fatMg", "carbs_g": "carbsMg", "protein_g": "proteinMg"}
CATALOG = {"fdc-168878": "white rice", "fdc-172421": "lentils", "fdc-173757": "chickpeas"}
ALIASES = {
    "egg white": "egg whites", "scrambled egg whites": "egg whites",
    "honeydew melons": "honeydew melon", "honeydew": "honeydew melon",
    "cantaloupe melon": "cantaloupe", "mixed berries": "berries",
    "pineapple chunks": "pineapple", "cauliflower florets": "cauliflower",
    "corn on cob": "corn on the cob", "beef steak": "steak", "pork slices": "pork",
    "potato": "potatoes", "cherry tomato": "cherry tomatoes",
    "black olives": "olives", "green olives": "olives", "salad greens": "mixed greens",
    "garbanzo beans": "chickpeas",
}
PREP = {"baked", "chopped", "cooked", "diced", "fresh", "grilled", "roasted", "sliced", "steamed"}
PROBLEMS = {
    "ai_busy", "ai_disabled", "ai_input_timeout", "ai_invalid_output", "ai_model_digest_mismatch",
    "ai_model_not_installed", "ai_not_configured", "ai_quota", "ai_timeout", "ai_unavailable",
    "invalid_proposal_token", "request_too_large", "unsupported_image", "unsupported_media_type",
}
QUESTIONS = {"choose_intent", "choose_item", "draft_item_limit", "model_needs_clarification",
             "need_portion", "photo_needs_clarification"}


class Failure(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status


def millis(start):
    return round((time.monotonic() - start) * 1000)


def parse_json(body):
    def invalid_constant(_):
        raise ValueError("nonfinite JSON value")

    return json.loads(body, object_pairs_hook=unique_keys, parse_constant=invalid_constant)


class Loopback:
    def __init__(self, port):
        self.port = port
        self.cookies = {}
        self.csrf = None

    def request(self, path, *, method="GET", body=None, raw=None, content_type=None, timeout=15, evidence=None):
        headers = {}
        if self.cookies:
            headers["Cookie"] = "; ".join(f"{key}={value}" for key, value in self.cookies.items())
        if method != "GET":
            headers["Origin"] = f"http://127.0.0.1:{self.port}"
            if self.csrf is not None:
                headers["X-CSRF-Token"] = self.csrf
        if body is not None:
            raw, content_type = json.dumps(body, allow_nan=False).encode("utf-8"), "application/json"
        if content_type:
            headers["Content-Type"] = content_type
        start = time.monotonic()
        try:
            with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)) as conn:
                conn.request(method, path, body=raw, headers=headers)
                with conn.getresponse() as response:
                    if evidence is not None:
                        evidence["http_status"] = response.status
                    result = response.status, response.headers, response.read(2 * 1024 * 1024 + 1)
            for value in result[1].get_all("Set-Cookie", []):
                for key, morsel in SimpleCookie(value).items():
                    if morsel.value:
                        self.cookies[key] = morsel.value
                    else:
                        self.cookies.pop(key, None)
            if len(result[2]) > 2 * 1024 * 1024:
                raise Failure("malformed", "reply_too_large")
            return result
        except TimeoutError:
            raise Failure("offline", "client_timeout") from None
        except (OSError, http.client.HTTPException):
            raise Failure("offline", "local_transport_error") from None
        finally:
            if evidence is not None:
                evidence["elapsed_ms"] = millis(start)


def validator(openapi):
    from jsonschema import Draft202012Validator, ValidationError, validators

    def decimal_multiple(checker, divisor, instance, schema):
        if checker.is_type(instance, "number") and Decimal(str(instance)) % Decimal(str(divisor)):
            yield ValidationError("quantity does not match the contract increment")

    precise = validators.extend(Draft202012Validator, {"multipleOf": decimal_multiple})
    components = openapi["components"]

    def validate(name, body):
        schema = {"components": components, "$ref": f"#/components/schemas/{name}"}
        if not precise(schema, format_checker=precise.FORMAT_CHECKER).is_valid(body):
            raise Failure("malformed", f"{name}_contract_invalid")

    return validate


def checked(reply, expected, schema=None, validate=None):
    status, _, raw = reply
    try:
        body = parse_json(raw) if raw else None
    except ValueError:
        raise Failure("malformed", "non_json_reply") from None
    if status != expected:
        code = body.get("code") if isinstance(body, dict) else None
        code = code if isinstance(code, str) and code in PROBLEMS else f"http_{status}"
        category = ("quota" if status == 429 else "unsupported" if status in (413, 415)
                    else "malformed" if code == "ai_invalid_output" else "offline" if status >= 500 else "unresolved")
        raise Failure(category, code)
    if schema:
        validate(schema, body)
    return body


def sign_in(app, mailpit, validate):
    known = lambda schema, path, status=200, **options: checked(app.request(API + path, **options), status, schema, validate)
    session = known("AuthSessionV1", "/auth/session")
    if session["authenticated"] or not session["available"]:
        raise Failure("offline", "isolated_auth_not_ready")
    app.csrf = session["csrfToken"]
    address = f"w6-{uuid4().hex}@example.test"
    challenge = known("AuthChallengeV1", "/auth/code", 202, method="POST", body={"email": address})
    for _ in range(24):
        messages = checked(mailpit.request("/api/v1/messages", timeout=3), 200)["messages"]
        captured = next((msg for msg in messages if any(to["Address"] == address for to in msg["To"])), None)
        if captured is not None:
            if not re.fullmatch(r"[a-zA-Z0-9_-]+", captured["ID"]):
                raise Failure("malformed", "mailpit_message_id_invalid")
            message = checked(mailpit.request(f"/api/v1/message/{captured['ID']}", timeout=3), 200)
            code = re.search(r"\bcode is ([0-9]{6})\b", message["Text"])
            if code is None:
                raise Failure("malformed", "synthetic_code_not_found")
            known("AuthVerificationV1", "/auth/verify", method="POST",
                  body={"challengeId": challenge["challengeId"], "code": code[1]})
            session = known("AuthSessionV1", "/auth/session")
            if not session["authenticated"] or session["timeZone"] != "Etc/UTC":
                raise Failure("offline", "synthetic_session_invalid")
            app.csrf = session["csrfToken"]
            return
        time.sleep(0.25)
    raise Failure("offline", "synthetic_delivery_timeout")


def key(name):
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", name).casefold()))


def equivalent(name):
    words = name.split()
    while words and words[0] in PREP:
        words.pop(0)
    if words and words[-1] in {"raw", "cooked"}:
        words.pop()
    base = " ".join(words)
    return ALIASES.get(base, base)


def reconcile(items, references, target):
    normalized = {ref["id"]: key(ref["name"]) for ref in references}
    assigned, used, possible_targets, ambiguous_rows = {}, set(), [], 0
    for row in items:
        if not row["included"]:
            continue
        food = row["food"]
        name = CATALOG.get(food["foodId"], key(row["name"])) if food is not None else key(row["name"])
        exact = [ref for ref, label in normalized.items() if name == label]
        candidates = exact or [ref for ref, label in normalized.items() if equivalent(name) == equivalent(label)]
        if target in candidates:
            possible_targets.append((row["id"], len(candidates)))
        if len(candidates) > 1:
            ambiguous_rows += 1
        if len(candidates) == 1 and candidates[0] not in used:
            assigned[row["id"]] = candidates[0]
            used.add(candidates[0])
    match = possible_targets[0][0] if len(possible_targets) == 1 and possible_targets[0][1] == 1 else None
    return assigned, match, len(possible_targets), ambiguous_rows


class Sanitizer:
    def __init__(self):
        self.ids, self.labels, self.states = {}, {}, {}

    def item_id(self, value):
        return f"row-{self.ids.setdefault(value, len(self.ids) + 1)}"

    def preview(self, value, elapsed, assignments, ambiguous):
        rows = value["items"]
        if len({row["id"] for row in rows}) != len(rows):
            raise Failure("malformed", "preview_duplicate_row_ids")
        for field in NUTRITION.values():
            amounts = [row["nutrition"][field] for row in rows if row["included"]]
            total = None if None in amounts else sum(amounts)
            if value["totals"][field] != total:
                raise Failure("malformed", "preview_included_totals_inconsistent")

        def metric(value):
            return None if value is None else value / 1000

        result = []
        for row in rows:
            state = json.dumps(row, sort_keys=True, allow_nan=False)
            result.append({
                "id": self.item_id(row["id"]),
                "name": f"label-{self.labels.setdefault(row['name'], len(self.labels) + 1)}",
                "state": self.states.setdefault(state, len(self.states) + 1),
                "included": row["included"],
                "grams": metric(row["weightMg"]),
                **{out: metric(row["nutrition"][field]) for out, field in NUTRITION.items()},
                "reference_id": assignments.get(row["id"]),
            })
        return {"elapsed_ms": elapsed, "items": result, "ambiguous_match_rows": ambiguous}


def multipart(data, revision):
    marker = uuid4().hex
    prefix = (
        f"--{marker}\r\nContent-Disposition: form-data; name=\"baseRevision\"\r\n\r\n{revision}\r\n"
        f"--{marker}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"meal.png\"\r\n"
        "Content-Type: image/png\r\n\r\n"
    )
    return prefix.encode("ascii") + data + f"\r\n--{marker}--\r\n".encode("ascii"), f"multipart/form-data; boundary={marker}"


def proposal(reply, revision, phase):
    if reply["baseRevision"] != revision:
        raise Failure("malformed", "proposal_revision_invalid")
    if reply["decision"] == "clarification":
        if any(reply[key] is not None for key in ("proposal", "preview", "document", "proposalToken")) or not reply["question"]:
            raise Failure("malformed", "clarification_shape_invalid")
        question = reply["question"]
        code = question["code"] if question["code"] in QUESTIONS else "clarification"
        if phase == "chat" and code == "need_portion" and "g" not in (question.get("units") or []):
            raise Failure("unsupported", "gram_unit_unsupported")
        raise Failure("unresolved", code)
    if not all(reply[key] for key in ("proposal", "preview", "document", "proposalToken")) or reply["question"] is not None:
        raise Failure("malformed", "proposal_shape_invalid")
    return reply["preview"]


def attempt(app, validate, meal, photo, wait_for_pace):
    result = {"dish_id": meal["dish_id"], "photo_sha256": meal["image"]["sha256"]}
    phase, draft, route = "create", None, None
    sanitize = Sanitizer()

    def call(path, status, schema, **options):
        return checked(app.request(API + path, **options), status, schema, validate)

    def get_current():
        return call(route, 200, "DiaryDraftV1")

    try:
        now = datetime.now(timezone.utc)
        draft = call("/drafts", 201, "DiaryDraftV1", method="POST", body={
            "title": "Qualification holdout", "eatenAtUtc": now.isoformat(),
            "diaryDate": now.date().isoformat(), "items": [],
        })
        route = f"/drafts/{draft['draftId']}"
        revision = draft["revision"]
        body, media = multipart(photo, revision)
        wait_for_pace()
        phase = "analyze"
        result[phase] = {}
        response = call(route + "/analyze", 200, "PhotoDraftProposalV1", method="POST",
                        raw=body, content_type=media, timeout=130, evidence=result[phase])
        before = proposal(response, revision, phase)
        target = meal["correction"]
        part = target["reference_id"]
        matched, item_id, candidates, ambiguous = reconcile(before["items"], meal["components"], part)
        result["target_candidates"] = candidates
        result["before"] = sanitize.preview(before, result[phase]["elapsed_ms"], matched, ambiguous)
        if get_current() != draft:
            raise Failure("malformed", "analyze_changed_saved_draft")
        if item_id is None:
            raise Failure("unresolved", "target_missing" if not candidates else "target_ambiguous")

        phase = "apply_photo"
        draft = call(route, 200, "DiaryDraftV1", method="PATCH", body={
            "expectedRevision": revision, "document": response["document"], "proposalToken": response["proposalToken"],
        })
        if draft["document"] != before or draft["revision"] != revision + 1:
            raise Failure("malformed", "accepted_photo_differs_from_preview")

        phase = "chat"
        grams, result[phase] = target["grams"], {}
        result["correction"] = {"item_id": sanitize.item_id(item_id), "grams": grams}
        correction = call(route + "/chat", 200, "EditDraftProposalV1", method="POST", timeout=50,
                          evidence=result[phase], body={
                              "baseRevision": draft["revision"], "message": f"Set it to {grams} grams.",
                              "context": {"intent": "setPortion", "selectedItemId": item_id,
                                          "portion": {"quantity": grams, "unit": "g"}},
                          })
        after = proposal(correction, draft["revision"], phase)
        matched, _, _, ambiguous = reconcile(after["items"], meal["components"], part)
        result["after"] = sanitize.preview(after, result[phase]["elapsed_ms"], matched, ambiguous)
        if get_current() != draft:
            raise Failure("malformed", "chat_changed_saved_draft")
        result["status"] = "ok"
    except Failure as error:
        result.update(status=error.status, reason=f"{phase}:{error}")
    finally:
        if route is not None:
            try:
                call(f"{route}?expectedRevision={draft['revision']}", 204, None, method="DELETE")
            except Failure:
                result.update(status="malformed", reason="discard:ephemeral_draft_not_discarded")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ports", type=Path, required=True, help="owned app, mailpit and ollama loopback ports")
    parser.add_argument("--photos", type=Path, required=True, help="the disposable verified fixture cache")
    parser.add_argument("--out", type=Path, required=True, help="new local file for sanitized observations only")
    args = parser.parse_args()
    try:
        ports = parse_json(args.ports.read_bytes())
        chosen = [ports[key] for key in ("app", "mailpit", "ollama")]
        if len(set(chosen)) != 3 or any(type(port) is not int or not 1024 <= port <= 65535 for port in chosen):
            raise Failure("malformed", "expected_distinct_loopback_ports")
        app, mailpit, ollama = (Loopback(port) for port in chosen)
        if hashlib.sha256(MANIFEST_PATH.read_bytes()).hexdigest() != MANIFEST_SHA:
            raise Failure("malformed", "frozen_manifest_hash_mismatch")
        manifest = load_manifest()
        photos = []
        for meal in manifest["meals"]:
            with (args.photos / f"{meal['dish_id']}.png").open("rb") as photo:
                data = photo.read(meal["image"]["bytes"] + 1)
            if len(data) != meal["image"]["bytes"] or hashlib.sha256(data).hexdigest() != meal["image"]["sha256"]:
                raise Failure("malformed", "cached_fixture_hash_mismatch")
            photos.append(data)
        status, _, api_bytes = app.request(API + "/openapi.json")
        if status != 200 or hashlib.sha256(api_bytes).hexdigest() != OPENAPI_SHA:
            raise Failure("malformed", "mounted_w4_openapi_hash_mismatch")
        validate = validator(parse_json(api_bytes))
        version = checked(ollama.request("/api/version"), 200)["version"]
        models = checked(ollama.request("/api/tags"), 200)["models"]
        if version != OLLAMA_VERSION or [(model["name"], model["digest"]) for model in models] != [(MODEL, DIGEST)]:
            raise Failure("offline", "isolated_model_version_or_digest_mismatch")
        show = checked(ollama.request("/api/show", method="POST", body={"model": MODEL}), 200)
        if not {"vision", "completion"} <= set(show["capabilities"]):
            raise Failure("unsupported", "isolated_model_capabilities_missing")
        runtime = checked(ollama.request("/api/ps"), 200)["models"]
        if [(model["name"], model["digest"], model["size_vram"]) for model in runtime] != [(MODEL, DIGEST, 0)]:
            raise Failure("unsupported", "preload_the_approved_model_on_cpu_with_zero_vram")
        if args.out.exists():
            raise Failure("malformed", "refusing_to_overwrite_a_holdout_run")
        sign_in(app, mailpit, validate)
        availability = checked(app.request(API + "/inference/availability"), 200, "InferenceAvailabilityV1", validate)
        if any(not availability[route]["available"] for route in ("analyzePhoto", "proposeEdit")):
            raise Failure("offline", "mounted_inference_not_ready")
        document = {
            "schema_version": 1, "mode": "local_ollama",
            "run": {
                "app_revision": APP_REVISION, "app_tree": APP_TREE, "ollama_version": OLLAMA_VERSION,
                "model": MODEL, "model_digest": f"sha256:{DIGEST}",
                "hardware": "AMD Ryzen 7 5800X; CPU taskset 0-3; four workers",
                "settings": (
                    "W4 defaults; Q4_K_M; CPU preload with zero VRAM; GPU backends disabled; "
                    "Ollama one loaded model and one parallel job; cloud disabled; "
                    "one synthetic session; images only; serial submits >=21 seconds apart; no retries; "
                    "one exact gram chat for a unique included target."
                ),
                "manifest_sha256": MANIFEST_SHA, "openapi_sha256": OPENAPI_SHA,
            },
            "observations": [],
        }
        with args.out.open("x", encoding="utf-8") as file:
            json.dump(document, file, indent=2, allow_nan=False)
        last_start = float("-inf")

        def pace():
            nonlocal last_start
            time.sleep(max(0, last_start + PACE_SECONDS - time.monotonic()))
            last_start = time.monotonic()

        print("Verified mounted W4, local model, fixtures and one disposable authenticated session.", flush=True)
        for meal, photo in zip(manifest["meals"], photos):
            row = attempt(app, validate, meal, photo, pace)
            document["observations"].append(row)
            with args.out.open("w", encoding="utf-8") as file:
                json.dump(document, file, indent=2, allow_nan=False)
                file.write("\n")
            print(len(document["observations"]), row["dish_id"], row.get("reason", "schema_checked_pair"), flush=True)
        checked(app.request(API + "/auth/sign-out", method="POST"), 204)
    except Failure as error:
        print(f"W4 evaluation stopped safely: {error}", file=sys.stderr)
        return 2
    except (ImportError, OSError, TypeError, ValueError, KeyError) as error:
        print(f"W4 evaluation stopped safely: {type(error).__name__}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
