#!/usr/bin/env python3
"""Verify the immutable Snackly CSV, then emit the small offline diary reference."""

import argparse
import csv
import hashlib
import io
import re
import unicodedata
from collections import defaultdict
from decimal import Decimal
from pathlib import Path

REVISION = "c5f7089b534fc794e89ac612c8866d735080ada2"
SHA256 = "eb4f1f5e8699a47b8f9358322f6b26d9d8219c72ffd9ba85c7ef08ee47de4adf"
OUTPUT = Path(__file__).resolve().parents[1] / "src/NomNomCam.Core/Diary/restaurant-2026-12-06.tsv"
NUTRIENTS = ("calories", "carbs_g", "protein_g", "fat_g", "fiber_g", "sodium_mg")
HEADER = ("chain", "item", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "sodium_mg",
          "coach_score", "tags", "source", "verified")


def key(text):
    text = unicodedata.normalize("NFKC", re.sub("[®™℠'’]", "", text)).lower()
    text = re.sub(r"\bw/(?=\s|$)", "with", text).replace("&", " and ")
    return " ".join(re.findall(r"\d+(?:[./]\d+)*(?![^\W_])|[^\W_]+", text))


def fixed(text):
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,3})?", text):
        raise ValueError(f"not a complete numeric nutrient: {text!r}")
    value = int(Decimal(text) * 1000)
    if value > 100_000_000:
        raise ValueError("published nutrient exceeds the supported range")
    return value


def generate(raw):
    if hashlib.sha256(raw).hexdigest() != SHA256:
        raise ValueError(f"expected source SHA-256 {SHA256} for {REVISION}")
    source = csv.DictReader(io.StringIO(raw.decode("utf-8-sig"), newline=""), strict=True)
    if tuple(source.fieldnames) != HEADER:
        raise ValueError("unexpected CSV header")
    eligible = defaultdict(list)
    for row in source:
        if (row["source"], row["verified"]) != ("official", "yes"):
            continue
        chain, item = row["chain"], row["item"]
        if None in row or not all(text == text.strip() and text and len(text) <= 120 and
                                  all(not unicodedata.category(char).startswith("C") for char in text)
                                  for text in (chain, item)):
            raise ValueError("invalid published chain name or item label")
        eligible[(key(chain), key(item))].append((chain, item, tuple(fixed(row[col]) for col in NUTRIENTS)))

    output = io.StringIO(newline="")
    output.write("id\tchain\titem\tkcalMilli\tcarbsMg\tproteinMg\tfatMg\n")
    chains, ids, conflicts, duplicates = set(), set(), 0, 0
    for identity, rows in sorted(eligible.items()):
        if len({values for _, _, values in rows}) > 1:
            conflicts += len(rows)
            continue  # No verified size or serving information distinguishes these rows.
        duplicates += len(rows) - 1
        chain, item, values = min(rows, key=lambda row: (" ®" in row[1], row[0], row[1]))
        id_suffix = hashlib.sha256("\n".join(identity).encode("utf-8")).hexdigest()[:24]
        if id_suffix in ids:
            raise ValueError("restaurant item identifier collision")
        ids.add(id_suffix)
        chains.add(chain)
        output.write("\t".join((id_suffix, chain, item, *map(str, values[:4]))) + "\n")
    print(f"{len(ids)} reference rows across {len(chains)} chains; "
          f"collapsed {duplicates} duplicate rows and excluded {conflicts} conflicting rows.")
    return output.getvalue().encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", type=Path, help=f"coach-score-items.csv from {REVISION}")
    parser.add_argument("--check", action="store_true", help="verify the committed artifact instead of writing it")
    args = parser.parse_args()
    try:
        generated = generate(args.csv.read_bytes())
        if args.check:
            if OUTPUT.read_bytes() != generated:
                parser.exit(1, "The restaurant catalog does not match the pinned CSV.\n")
        else:
            OUTPUT.write_bytes(generated)
        print(f"Generated SHA-256: {hashlib.sha256(generated).hexdigest()}")
    except (OSError, ValueError, csv.Error) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
