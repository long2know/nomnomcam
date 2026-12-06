#!/usr/bin/env python3
"""Score recorded holdout drafts offline, without calling a model."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import statistics
import sys

from fixtures import NUTRIENTS, SHA256, has_pattern, is_number, load_manifest


ITEM_FIELDS = ("name", "grams", *NUTRIENTS)
STATUSES = ("ok", "offline", "unresolved", "malformed", "incomplete")
RUN_FIELDS = ("app_revision", "ollama_version", "model", "model_digest", "hardware", "settings")


class Incomplete(ValueError):
    pass


class Unresolved(ValueError):
    pass


def field(obj, key):
    if not isinstance(obj, dict):
        raise ValueError(f"{key} must belong to an object")
    if key not in obj:
        raise Incomplete(f"missing {key}")
    return obj[key]


def text(value, label):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a nonempty string")
    return value


def number(obj, key):
    value = field(obj, key)
    if not is_number(value):
        raise ValueError(f"{key} must be a finite number between 0 and 1 billion")
    return value


def score_stage(stage, meal):
    duration = number(stage, "elapsed_ms")
    items = field(stage, "items")
    if not isinstance(items, list):
        raise ValueError("items must be an array")
    reference_ids = {ref["id"] for ref in meal["components"]}
    rows, matched, spurious = {}, set(), []
    for item in items:
        item_id = text(field(item, "id"), "item id")
        if item_id in rows:
            raise ValueError(f"duplicate item id: {item_id}")
        match = field(item, "reference_id")
        if match is None:
            spurious.append(item_id)
        else:
            match = text(match, "reference_id")
            if match not in reference_ids or match in matched:
                raise ValueError(f"unknown or duplicate component match: {match}")
            matched.add(match)
        rows[item_id] = {
            "reference_id": match,
            "name": text(field(item, "name"), "item name"),
            **{key: number(item, key) for key in ITEM_FIELDS[1:]},
        }
    estimates = {key: math.fsum(item[key] for item in rows.values()) for key in NUTRIENTS}
    errors = {key: abs(estimates[key] - meal["totals"][key]) for key in NUTRIENTS}
    missing = sorted(reference_ids - matched)
    return {
        "kcal_ape_pct": errors["kcal"] / meal["totals"]["kcal"] * 100,
        "macro_ae_g": {key: errors[key] for key in NUTRIENTS[1:]},
        "elapsed_ms": duration,
        "missing_components": {"count": len(missing), "reference_ids": missing},
        "spurious_components": {"count": len(spurious), "item_ids": sorted(spurious)},
    }, rows


def score_meal(meal, observations):
    result = {"dish_id": meal["dish_id"], "stratum": meal["stratum"]}
    if not observations:
        return dict(result, status="incomplete", reason="no observation for held-out dish")
    if len(observations) != 1:
        return dict(result, status="malformed", reason=f"{len(observations)} observations for one dish")
    obs = observations[0]
    phase = "observation"
    try:
        status = field(obs, "status")
        if status not in STATUSES:
            raise ValueError("unknown status")
        if status == "ok" or "before" in obs or "photo_sha256" in obs:
            if field(obs, "photo_sha256") != meal["image"]["sha256"]:
                raise ValueError("photo_sha256 does not match the held-out PNG")
        if status == "ok" or "before" in obs:
            phase = "before"
            result["before"], before = score_stage(field(obs, "before"), meal)
        if status != "ok":
            return dict(result, status=status, reason=text(field(obs, "reason"), "reason"))

        phase = "after"
        result["after"], after = score_stage(field(obs, "after"), meal)
        phase = "correction"
        correction = field(obs, "correction")
        target = text(field(correction, "item_id"), "correction item_id")
        grams = number(correction, "grams")
        if correction.keys() != {"item_id", "grams"}:
            raise ValueError("record exactly one item_id and grams")
        reference = meal["correction"]
        if before.get(target, {}).get("reference_id") != reference["reference_id"]:
            raise Unresolved("the initial draft has no matching correction target at that item_id")

        def captured(rows, item_id):
            return tuple(rows[item_id][key] for key in ITEM_FIELDS) if item_id in rows else None

        changed = sorted(item_id for item_id in (before.keys() | after.keys()) - {target}
                         if captured(before, item_id) != captured(after, item_id))
        result["unrelated_changes"] = {"count": len(changed), "item_ids": changed}
        corrected = after.get(target, {})
        if (
            grams != reference["grams"]
            or corrected.get("grams") != grams
            or corrected.get("reference_id") != reference["reference_id"]
        ):
            raise Unresolved("the same target must accept the prespecified grams in the corrected draft")
        return dict(result, status="ok")
    except Incomplete as error:
        return dict(result, status="incomplete", reason=f"{phase}: {error}")
    except Unresolved as error:
        return dict(result, status="unresolved", reason=f"{phase}: {error}")
    except ValueError as error:
        return dict(result, status="malformed", reason=f"{phase}: {error}")


def median_p90(values):
    ordered = sorted(values)
    return {"median": statistics.median(ordered), "p90": ordered[math.ceil(0.9 * len(ordered)) - 1]}


def summarize(stages):
    if not stages:
        return None
    return {
        "kcal_ape_pct": median_p90(stage["kcal_ape_pct"] for stage in stages),
        "macro_mae_g": {key: statistics.mean(stage["macro_ae_g"][key] for stage in stages)
                        for key in NUTRIENTS[1:]},
        "elapsed_ms": median_p90(stage["elapsed_ms"] for stage in stages),
        **{key: sum(stage[key]["count"] for stage in stages)
           for key in ("missing_components", "spurious_components")},
    }


def score(manifest, document, read_error=None):
    expected = {meal["dish_id"]: meal for meal in manifest["meals"]}
    records, input_issues = defaultdict(list), []
    mode, run = None, None
    if read_error is not None:
        input_issues.append(read_error)
    elif not isinstance(document, dict):
        input_issues.append("observations document must be an object")
    else:
        if type(document.get("schema_version")) is not int or document["schema_version"] != 1:
            input_issues.append("expected observations schema_version 1")
        mode = document.get("mode")
        if mode not in ("synthetic", "local_ollama"):
            input_issues.append("mode must be synthetic or local_ollama")
            mode = None
        if mode == "local_ollama":
            try:
                run = {key: text(field(field(document, "run"), key), key) for key in RUN_FIELDS}
                if not run["model_digest"].startswith("sha256:") or not has_pattern(run["model_digest"][7:], SHA256):
                    raise ValueError("model_digest must be sha256:<64 lowercase hex characters>")
            except ValueError as error:
                input_issues.append(f"run: {error}")

        rows = document.get("observations")
        if not isinstance(rows, list):
            input_issues.append("observations must be an array")
            rows = []
        for index, row in enumerate(rows, start=1):
            dish_id = row.get("dish_id") if isinstance(row, dict) else None
            if not isinstance(dish_id, str):
                input_issues.append(f"observation {index} has no valid dish_id")
            elif dish_id not in expected:
                input_issues.append(f"observation {index} names an unexpected dish: {dish_id}")
            else:
                records[dish_id].append(row)

    results = [score_meal(meal, records[dish_id]) for dish_id, meal in expected.items()]
    counts = {key: sum(result["status"] == key for result in results) for key in STATUSES}
    counts.update(expected=len(expected), input_issues=len(input_issues))
    pairs = [result for result in results if result["status"] == "ok"]
    summary = {step: summarize([result[step] for result in pairs]) for step in ("before", "after")}
    changes = [result["unrelated_changes"]["count"] for result in results if "unrelated_changes" in result]
    summary["unrelated_changed_items"] = sum(changes) if changes else None

    reasons = []
    if mode != "local_ollama":
        reasons.append("not_measured_local_ollama")
    if input_issues:
        reasons.append("input_issues")
    if len(pairs) != len(expected):
        reasons.append("incomplete_or_invalid_pairs")
    if any(changes):
        reasons.append("unrelated_items_changed")
    if summary["after"] is not None and summary["after"]["kcal_ape_pct"]["median"] > 25:
        reasons.append("post_correction_median_over_25_pct")
    return {
        "schema_version": 1,
        "mode": mode,
        "run": run,
        "qualification": {"status": "not_qualified" if reasons else "provisional_pass", "reasons": reasons},
        "counts": counts,
        "input_issues": input_issues,
        "summary": summary,
        "meals": results,
    }


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate key in observations JSON")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("observations", type=Path)
    args = parser.parse_args()
    try:
        manifest = load_manifest()
    except (ValueError, KeyError, TypeError, OSError) as error:
        print(f"Invalid manifest: {error}", file=sys.stderr)
        return 2
    read_failed = False
    try:
        with args.observations.open(encoding="utf-8") as file:
            document = json.load(file, object_pairs_hook=unique_keys)
        report = score(manifest, document)
    except (ValueError, OSError) as error:
        read_failed = True
        report = score(manifest, None, read_error=f"cannot read observations JSON: {error}")
    print(json.dumps(report, indent=2, allow_nan=False))
    if read_failed:
        return 2
    return 0 if report["qualification"]["status"] == "provisional_pass" else 1


if __name__ == "__main__":
    sys.exit(main())
