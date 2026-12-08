#!/usr/bin/env python3
"""Generate the v1 diary references from the pinned USDA FNDDS archive."""

import argparse
from collections import Counter
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import sys
import unicodedata
import zipfile


ARCHIVE_SHA256 = "dfb06ae7ddc397ccd570b91c14b75438ab2ba39f64f22d321f61d4a52a77f3eb"
SR_LEGACY_IDS = {168878, 172097, 172421, 173757, 174530}

# Appendix I, Mixed Dishes, with the category spellings used in the FDC JSON.
MIXED_DISHES = {
    "Meat mixed dishes",
    "Poultry mixed dishes",
    "Seafood mixed dishes",
    "Bean, pea, legume dishes",
    "Vegetable dishes",
    "Rice mixed dishes",
    "Pasta mixed dishes, excludes macaroni and cheese",
    "Macaroni and cheese",
    "Turnovers and other grain-based items",
    "Fried rice and lo/chow mein",
    "Stir-fry and soy-based sauce mixtures",
    "Egg rolls, dumplings, sushi",
    "Burritos and tacos",
    "Nachos",
    "Other Mexican mixed dishes",
    "Pizza",
    "Burgers",
    "Frankfurter sandwiches",
    "Chicken fillet sandwiches",
    "Egg/breakfast sandwiches",
    "Cheese sandwiches",
    "Peanut butter and jelly sandwiches",
    "Seafood sandwiches",
    "Deli and cured meat sandwiches",
    "Meat and BBQ sandwiches",
    "Vegetable sandwiches/burgers",
    "Soups, broth-based",
    "Soups, cream-based",
    "Ramen and Asian broth-based soups",
}

# FDC ID -> (unit, maximum per 100 g), in diary nutrition field order.
NUTRIENTS = {1008: ("kcal", 1000), 1005: ("g", 100), 1003: ("g", 100), 1004: ("g", 100)}


def is_number(value):
    return type(value) is int or (type(value) is Decimal and value.is_finite())


def nutrition(food):
    amounts = {}
    for row in food.get("foodNutrients", []):
        nutrient = row["nutrient"]
        nutrient_id = nutrient["id"]
        if nutrient_id not in NUTRIENTS:
            continue
        unit, maximum = NUTRIENTS[nutrient_id]
        amount = row.get("amount")
        if (nutrient_id in amounts or nutrient.get("unitName") != unit
                or not is_number(amount) or not 0 <= amount <= maximum):
            return None
        numerator, denominator = Decimal(amount).as_integer_ratio()
        fixed, remainder = divmod(numerator * 1000, denominator)
        if remainder:
            return None
        amounts[nutrient_id] = fixed
    return tuple(amounts[key] for key in NUTRIENTS) if len(amounts) == len(NUTRIENTS) else None


def has_known_gram_portion(food):
    for portion in food.get("foodPortions", []):
        code = portion.get("modifier")
        name = portion.get("portionDescription")
        grams = portion.get("gramWeight")
        if (isinstance(code, str) and len(code) == 5 and code.isascii() and code.isdecimal() and code != "90000"
                and isinstance(name, str) and name.strip() and is_number(grams) and grams > 0):
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    with args.archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != ARCHIVE_SHA256:
            parser.error("archive SHA-256 does not match the pinned FNDDS 2021–2023 ZIP")
        source.seek(0)
        with zipfile.ZipFile(source) as archive, archive.open("surveyDownload.json") as entry:
            foods = json.load(entry, parse_float=Decimal)["SurveyFoods"]

    seen = set(SR_LEGACY_IDS)
    rows = []
    excluded = Counter()
    for food in foods:
        fdc_id = food.get("fdcId")
        name = food.get("description")
        if type(fdc_id) is not int or fdc_id <= 0 or fdc_id in seen:
            parser.error(f"invalid or repeated FDC ID: {fdc_id}")
        seen.add(fdc_id)
        if food.get("dataType") != "Survey (FNDDS)" or food.get("publicationDate") != "10/31/2024":
            parser.error(f"unexpected dataset or release for FDC ID {fdc_id}")

        amounts = nutrition(food)
        if amounts is None:
            excluded["missing or invalid nutrients"] += 1
        elif food["wweiaFoodCategory"]["wweiaFoodCategoryDescription"] not in MIXED_DISHES:
            excluded["outside Mixed Dishes"] += 1
        elif (not isinstance(name, str) or not name or name.strip() != name
              or any(unicodedata.category(char) == "Cc" for char in name)):
            excluded["invalid description"] += 1
        elif not has_known_gram_portion(food):
            excluded["no known gram portion"] += 1
        else:
            rows.append((fdc_id, name, *amounts))

    args.output.write_bytes("".join("\t".join(map(str, row)) + "\n" for row in sorted(rows)).encode("utf-8"))
    print(f"Imported {len(rows)} of {len(foods)} records; excluded {dict(sorted(excluded.items()))}", file=sys.stderr)


if __name__ == "__main__":
    main()
