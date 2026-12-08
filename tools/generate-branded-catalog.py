#!/usr/bin/env python3
"""Generate the private barcode index from the pinned USDA Branded Foods download."""

import argparse
from collections import Counter
from contextlib import closing
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
import gzip
import hashlib
import io
import json
from pathlib import Path
import sqlite3
import zipfile


RELEASE = date(2026, 10, 29)
MEMBER = f"FoodData_Central_branded_food_json_{RELEASE}.json"
SOURCE_SHA256 = "149e0bce3477e90953d90b65b1af69b16407bfadc86926a9f4e16ba7dc227f4e"
OUTPUT = Path(__file__).resolve().parents[1] / "src/NomNomCam.Core/Diary/branded-us-2026-10-29.tsv.gz"
NUTRIENTS = (
    (1008, "kcal", "calories", 1000),
    (1005, "g", "carbohydrates", 100),
    (1003, "g", "protein", 100),
    (1004, "g", "fat", 100),
)
NUTRIENT_IDS = {item[0] for item in NUTRIENTS}


def gtin(value):
    if not isinstance(value, str) or len(value) not in (8, 12, 13, 14) or not value.isascii() or not value.isdecimal():
        return None
    weighted = sum(int(digit) * (3 if i % 2 else 1) for i, digit in enumerate(reversed(value)))
    return value.zfill(14) if weighted % 10 == 0 and value.strip("0") else None


def records(stream):
    # This pinned release has one complete food JSON object per line, inside the array.
    if stream.readline().strip() != b'{"BrandedFoods": [':
        raise ValueError("Unexpected Branded Foods JSON header")
    for line in stream:
        line = line.strip()
        if line.endswith(b","):
            yield json.loads(line[:-1], parse_float=Decimal)
        elif line.endswith(b"]}"):
            if stream.read(1):
                raise ValueError("Unexpected Branded Foods JSON end")
            yield json.loads(line[:-2], parse_float=Decimal)
            return
        else:
            raise ValueError("Missing Branded Foods record separator")
    raise ValueError("Truncated Branded Foods JSON")


def fdc_date(value):
    if isinstance(value, str):
        try:
            month, day, year = (int(part) for part in value.split("/"))
            return date(year, month, day)
        except ValueError:
            pass
    return date.min


def label_text(value):
    text = " ".join(value.split()) if isinstance(value, str) else ""
    return text if 0 < len(text) <= 240 and not any(ord(ch) < 32 or ord(ch) == 127 for ch in text) else None


def measured(value, maximum):
    return type(value) in (int, Decimal) and 0 <= value <= maximum


def milli(value):
    return int((Decimal(value) * 1000).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def label(food):
    if food.get("discontinuedDate"):
        return "discontinued", None
    if str(food.get("servingSizeUnit", "")).strip().lower() not in ("g", "grm"):
        return "not_gram_basis", None
    size = food.get("servingSize")
    if not measured(size, 10_000) or milli(size) == 0:
        return "invalid_serving", None
    name = label_text(food.get("description"))
    brand = label_text(food.get("brandName")) or label_text(food.get("brandOwner"))
    if not name or not brand:
        return "missing_product", None

    label_values = food.get("labelNutrients") or {}
    amounts = {}
    for entry in food.get("foodNutrients") or ():
        nutrient = entry["nutrient"]
        nutrient_id = nutrient["id"]
        if nutrient_id in NUTRIENT_IDS:
            if nutrient_id in amounts:
                return "ambiguous_nutrients", None
            amounts[nutrient_id] = (
                str(nutrient.get("unitName", "")).lower(), entry.get("amount"),
                (entry.get("foodNutrientDerivation") or {}).get("code"),
            )
    nutrition = []
    for nutrient_id, unit, field, maximum in NUTRIENTS:
        actual_unit, amount, derivation = amounts.get(nutrient_id, (None, None, None))
        value = (label_values.get(field) or {}).get("value")
        if actual_unit != unit or not measured(amount, maximum) or not measured(value, maximum * 100):
            return "incomplete_nutrients", None
        # A %DV-derived amount alone is not a measured value on the product label.
        if derivation != "LCCS" or (value == 0) != (amount == 0):
            return "not_label_amount", None
        scaled = milli(amount)
        if scaled == 0 and amount != 0:
            return "unrepresentable_nutrients", None
        nutrition.append(scaled)
    return "included", (milli(size), *nutrition, name, brand)


def generate(foods):
    counts = Counter()
    content = io.BytesIO()
    with closing(sqlite3.connect(":memory:")) as index:
        index.executescript("""
            PRAGMA temp_store = MEMORY;
            CREATE TABLE latest (
                gtin TEXT PRIMARY KEY, published TEXT NOT NULL, modified TEXT NOT NULL, available TEXT NOT NULL,
                fdc INTEGER NOT NULL, reason TEXT NOT NULL, row TEXT
            ) WITHOUT ROWID;
        """)

        def candidates():
            for food in foods:
                counts["source_records"] += 1
                if food.get("dataType") != "Branded" or food.get("marketCountry") != "United States":
                    continue
                counts["us_records"] += 1
                code = gtin(food.get("gtinUpc"))
                fdc_id = food.get("fdcId")
                published = fdc_date(food.get("publicationDate"))
                if not code or type(fdc_id) is not int or not 0 < fdc_id < 2**31 or not date.min < published <= RELEASE:
                    continue
                counts["us_valid_candidates"] += 1
                modified = fdc_date(food.get("modifiedDate"))
                available = fdc_date(food.get("availableDate"))
                status, fields = label(food)
                row = "\t".join(map(str, (code, fdc_id, published, *fields))) if fields else None
                yield code, str(published), str(modified), str(available), fdc_id, status, row

        # Resolve versions before publishing only complete rows; don't resurrect an older label.
        index.executemany("""
            INSERT INTO latest VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(gtin) DO UPDATE SET
                published = excluded.published, modified = excluded.modified, available = excluded.available,
                fdc = excluded.fdc, reason = excluded.reason, row = excluded.row
            WHERE (excluded.published, excluded.modified, excluded.available, excluded.fdc)
                  > (latest.published, latest.modified, latest.available, latest.fdc)
        """, candidates())
        counts.update(dict(index.execute("SELECT reason, COUNT(*) FROM latest GROUP BY reason")))
        counts["latest_us_codes"] = index.execute("SELECT COUNT(*) FROM latest").fetchone()[0]
        with gzip.GzipFile(filename="", mode="wb", fileobj=content, compresslevel=9, mtime=0) as output:
            for (row,) in index.execute("SELECT row FROM latest WHERE row IS NOT NULL ORDER BY gtin"):
                output.write((row + "\n").encode("utf-8"))
    return content.getvalue(), counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--check", action="store_true", help="compare regenerated bytes to the checked-in index")
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args()
    with args.archive.open("rb") as source:
        source_hash = hashlib.file_digest(source, "sha256").hexdigest()
    if source_hash != SOURCE_SHA256:
        parser.exit(1, f"Wrong USDA archive SHA-256: {source_hash}\n")
    with zipfile.ZipFile(args.archive) as source, source.open(MEMBER) as stream:
        output, counts = generate(records(stream))
    print(json.dumps({
        **counts, "source_sha256": source_hash, "output_bytes": len(output),
        "output_sha256": hashlib.sha256(output).hexdigest(),
    }, indent=2, sort_keys=True))
    if args.check:
        if args.output.read_bytes() != output:
            parser.exit(1, "The bundled branded catalog differs from the regenerated index.\n")
    else:
        args.output.write_bytes(output)


if __name__ == "__main__":
    main()
