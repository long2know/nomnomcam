#!/usr/bin/env python3
"""Verify the frozen public Nutrition5k fixtures; optionally cache their photos."""

import argparse
from collections import Counter
from contextlib import closing
import csv
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import http.client
import json
from pathlib import Path
import re
import sys
import time


MANIFEST_PATH = Path(__file__).with_name("manifest.json")
CHECKOUT = MANIFEST_PATH.resolve().parents[2]
HOST = "storage.googleapis.com"
ROOT = "/nutrition5k_dataset/nutrition5k_dataset"
DOCUMENTATION_COMMIT = "c1f80d7227568cd2e3e8dd6ea214f6b08d5cccf1"
SPLIT = "dish_ids/splits/depth_test_ids.txt"
CAFES = {cafe: f"metadata/dish_metadata_{cafe}.csv" for cafe in ("cafe1", "cafe2")}
STRATA = ("paired", "composed", "mixed", "complex")
PER_STRATUM = 5
NUTRIENTS = ("kcal", "fat_g", "carbs_g", "protein_g")
TOTALS = (*NUTRIENTS, "grams")
DISH_ID = re.compile(r"dish_[0-9]{10}")
INGREDIENT_ID = re.compile(r"ingr_[0-9]{10}")
SHA256 = re.compile(r"[0-9a-f]{64}")
SOURCE_LIMIT = 3 * 1024 * 1024
IMAGE_LIMIT = 4 * 1024 * 1024
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def has_pattern(value, pattern):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def is_number(value):
    return type(value) in (int, float) and 0 <= value <= 1_000_000_000


def check_pin(pin, limit):
    if not (
        isinstance(pin, dict)
        and has_pattern(pin.get("generation"), re.compile(r"[0-9]{1,20}"))
        and type(pin.get("bytes")) is int
        and 0 < pin["bytes"] <= limit
        and has_pattern(pin.get("sha256"), SHA256)
    ):
        raise ValueError("invalid pinned object generation, length, or SHA-256")


def stratum(components):
    count = sum(part["grams"] >= 15 for part in components)
    if count >= 6:
        return "complex"
    if count >= 4:
        return "mixed"
    return {2: "paired", 3: "composed"}.get(count)


def correction_for(components):
    part = min(components, key=lambda x: (-x["grams"], x["id"]))
    grams = Decimal(str(part["grams"])).quantize(Decimal(1), rounding=ROUND_HALF_UP)
    return {"reference_id": part["id"], "grams": int(grams)}


def load_manifest():
    with MANIFEST_PATH.open(encoding="utf-8") as file:
        manifest = json.load(file)
    if (
        manifest["schema_version"] != 1
        or manifest["dataset"]["documentation_commit"] != DOCUMENTATION_COMMIT
        or manifest["dataset"]["license"] != "CC-BY-4.0"
        or manifest["dataset"]["gcs_root"] != f"https://{HOST}{ROOT}/"
        or set(manifest["sources"]) != {SPLIT, *CAFES.values()}
    ):
        raise ValueError("unrecognized dataset provenance")
    for pin in manifest["sources"].values():
        check_pin(pin, SOURCE_LIMIT)

    ids, digests = set(), set()
    strata = Counter()
    for meal in manifest["meals"]:
        dish_id = meal["dish_id"]
        if not has_pattern(dish_id, DISH_ID) or dish_id in ids or meal["cafe"] not in CAFES:
            raise ValueError(f"invalid or duplicate dish: {dish_id}")
        ids.add(dish_id)
        check_pin(meal["image"], IMAGE_LIMIT)
        digest = meal["image"]["sha256"]
        if digest in digests:
            raise ValueError(f"duplicate photograph: {dish_id}")
        digests.add(digest)
        if not all(is_number(meal["totals"][key]) for key in TOTALS) or any(
            meal["totals"][key] < 150 for key in ("kcal", "grams")
        ):
            raise ValueError(f"invalid reference totals: {dish_id}")

        component_ids = set()
        for part in meal["components"]:
            if (
                not has_pattern(part["id"], INGREDIENT_ID)
                or part["id"] in component_ids
                or not isinstance(part["name"], str)
                or not part["name"].strip()
                or not is_number(part["grams"])
            ):
                raise ValueError(f"invalid reference component: {dish_id}")
            component_ids.add(part["id"])
        bucket = stratum(meal["components"])
        if bucket is None or meal["stratum"] != bucket or meal["correction"] != correction_for(meal["components"]):
            raise ValueError(f"invalid stratum or correction: {dish_id}")
        strata[bucket] += 1
    if strata != {bucket: PER_STRATUM for bucket in STRATA}:
        raise ValueError("expected exactly 20 dishes, five per stratum")
    return manifest


def download(path, pin):
    with closing(http.client.HTTPSConnection(HOST, timeout=15)) as conn:
        conn.request("GET", f"{ROOT}/{path}?generation={pin['generation']}", headers={"Accept-Encoding": "identity"})
        with conn.getresponse() as response:
            if (
                response.status != 200
                or response.headers.get("x-goog-generation") != pin["generation"]
                or response.headers.get("Content-Length") != str(pin["bytes"])
            ):
                raise ValueError(f"{path}: HTTP {response.status} or unexpected generation/length")
            data = bytearray()
            deadline = time.monotonic() + 30
            while len(data) < pin["bytes"]:
                chunk = response.read1(min(65536, pin["bytes"] - len(data)))
                if time.monotonic() > deadline:
                    raise ValueError(f"{path}: download deadline exceeded")
                if not chunk:
                    break
                data.extend(chunk)
    if len(data) != pin["bytes"] or hashlib.sha256(data).hexdigest() != pin["sha256"]:
        raise ValueError(f"{path}: byte length or SHA-256 mismatch")
    return data


def select_meals(sources):
    split = sources[SPLIT].decode("utf-8").splitlines()
    held_out = set(split)
    if len(split) != len(held_out) or not all(has_pattern(dish_id, DISH_ID) for dish_id in split):
        raise ValueError("invalid depth test split")
    candidates = {}
    for cafe, path in CAFES.items():
        for row in csv.reader(sources[path].decode("utf-8").splitlines()):
            if not row or row[0] not in held_out:
                continue
            dish_id, kcal, grams, fat, carbs, protein, *ingredients = row
            if dish_id in candidates or not ingredients or len(ingredients) % 7:
                raise ValueError(f"invalid or duplicate held-out metadata row: {dish_id}")
            components = [
                {"id": ingredients[i], "name": ingredients[i + 1], "grams": float(ingredients[i + 2])}
                for i in range(0, len(ingredients), 7)
            ]
            candidates[dish_id] = {
                "dish_id": dish_id,
                "cafe": cafe,
                "stratum": stratum(components),
                "totals": dict(zip(TOTALS, map(float, (kcal, fat, carbs, protein, grams)))),
                "correction": correction_for(components),
                "components": components,
            }
    if candidates.keys() != held_out:
        raise ValueError("metadata does not cover the full depth test split")

    def rank(dish_id):
        return hashlib.sha256(f"nomnomcam-nutrition5k-v1:{dish_id}".encode("ascii")).digest(), dish_id

    ranked = [candidates[dish_id] for dish_id in sorted(candidates, key=rank)]
    selected, signatures, timestamps = [], set(), []
    for bucket in STRATA:
        picked = 0
        for meal in ranked:
            if meal["stratum"] != bucket or min(meal["totals"]["kcal"], meal["totals"]["grams"]) < 150:
                continue
            signature = tuple(sorted(x["id"] for x in meal["components"] if x["grams"] >= 15))
            timestamp = int(meal["dish_id"][5:])
            if signature in signatures or any(abs(timestamp - existing) < 1800 for existing in timestamps):
                continue
            selected.append(meal)
            signatures.add(signature)
            timestamps.append(timestamp)
            picked += 1
            if picked == PER_STRATUM:
                break
        if picked != PER_STRATUM:
            raise ValueError(f"not enough held-out dishes in stratum {bucket}")
    return selected


def verify_sources(manifest):
    sources = {path: download(path, pin) for path, pin in manifest["sources"].items()}
    frozen = [{key: value for key, value in meal.items() if key != "image"} for meal in manifest["meals"]]
    if select_meals(sources) != frozen:
        raise ValueError("frozen IDs, corrections, or reference labels differ from the pinned sources/selection")
    return len(manifest["meals"])


def verify_images(manifest, cache=None):
    if cache is not None:
        cache = cache.resolve()
        if cache.is_relative_to(CHECKOUT) or cache.exists():
            raise ValueError("cache must be a new directory outside the checkout")
    images = {}
    for meal in manifest["meals"]:
        dish_id = meal["dish_id"]
        data = download(f"imagery/realsense_overhead/{dish_id}/rgb.png", meal["image"])
        if not data.startswith(PNG_SIGNATURE):
            raise ValueError(f"{dish_id}: expected original RGB PNG")
        if cache is not None:
            images[f"{dish_id}.png"] = data
    if cache is not None:
        cache.mkdir(mode=0o700)
        written = []
        try:
            for name, data in images.items():
                with (cache / name).open("xb") as file:
                    written.append(cache / name)
                    file.write(data)
        except OSError:
            for path in written:
                path.unlink()
            cache.rmdir()
            raise
    return len(manifest["meals"]), sum(meal["image"]["bytes"] for meal in manifest["meals"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("verify-sources", help="reproduce the selected references using the pinned split and metadata")
    commands.add_parser("verify-images", help="verify the pinned original PNGs in memory without saving them")
    fetch = commands.add_parser("fetch", help="verify and save the fixed PNGs to a fresh operator cache")
    fetch.add_argument("cache", type=Path)
    args = parser.parse_args()
    try:
        manifest = load_manifest()
        if args.command == "verify-sources":
            print(f"Verified sources and deterministic selection for {verify_sources(manifest)} depth-test dishes.")
        else:
            count, size = verify_images(manifest, getattr(args, "cache", None))
            print(f"Verified {count} original PNGs ({size} bytes) by generation, length and SHA-256.")
    except (ValueError, KeyError, TypeError, OSError, http.client.HTTPException) as error:
        print(f"Fixture verification failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
