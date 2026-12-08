#!/usr/bin/env python3
"""Extract recipe ingredient references from the pinned USDA SR Legacy release."""
import argparse
from collections import Counter
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import re
import unicodedata
import zipfile


ZIP_SHA256 = "0fe8ae486a2c8eb42cb96413f058deb51863a46c8fb8eeb4b1fb45006dd338ef"
ZIP_ENTRY = "FoodData_Central_sr_legacy_food_json_2018-04.json"
# These IDs already have versioned references in the diary.
DIARY_IDS = {168878, 172097, 172421, 173757, 174530}
CATEGORIES = {
    "Beef Products", "Cereal Grains and Pasta", "Dairy and Egg Products", "Fats and Oils",
    "Finfish and Shellfish Products", "Fruits and Fruit Juices", "Lamb, Veal, and Game Products",
    "Legumes and Legume Products", "Nut and Seed Products", "Pork Products", "Poultry Products",
    "Spices and Herbs", "Vegetables and Vegetable Products",
}
PANTRY_PREFIXES = {
    "Baked Products": ("Leavening agents,",),
    "Beverages": ("Water, bottled, generic",),
    "Soups, Sauces, and Gravies": ("Soup, beef broth", "Soup, chicken broth", "Soup, vegetable broth"),
    "Sweets": ("Sugars,", "Honey", "Molasses", "Syrups, maple", "Chocolate, dark",
               "Cocoa, dry powder, unsweetened"),
}
# Diary field order: kcal, carbohydrate, protein, fat per 100 g.
NUTRIENTS = {1008: ("kcal", 1000), 1005: ("g", 100), 1003: ("g", 100), 1004: ("g", 100)}
MEASURES = {
    "cup": "cup", "cup, chopped": "cup_chopped", "cup, diced": "cup_diced",
    "cup, sliced": "cup_sliced", "cup, packed": "cup_packed", "cup, sifted": "cup_sifted",
    "cup, unsifted": "cup_unsifted", "cup, mashed": "cup_mashed",
    "tablespoon": "tbsp", "tbsp": "tbsp", "teaspoon": "tsp", "tsp": "tsp",
    "stick": "stick", "clove": "clove", "slice": "slice",
    "small": "small", "medium": "medium", "large": "large",
}


def fixed(value, maximum):
    if type(value) not in (int, Decimal) or not 0 <= value <= maximum:
        return None
    scaled = Decimal(value) * 1000
    return int(scaled) if scaled == scaled.to_integral_value() else None


def nutrition(food):
    values = {}
    for row in food.get("foodNutrients", []):
        nutrient = row["nutrient"]
        key = nutrient["id"]
        if key in NUTRIENTS:
            unit, maximum = NUTRIENTS[key]
            value = fixed(row.get("amount"), maximum)
            if key in values or value is None or nutrient["unitName"] != unit:
                return None
            values[key] = value
    return tuple(values[key] for key in NUTRIENTS) if len(values) == len(NUTRIENTS) else None


def servings(food):
    units = {}
    for row in food.get("foodPortions", []):
        # SR Legacy's household unit lives in `modifier`; ambiguous or varying preparations remain grams-only.
        modifier = row.get("modifier", "")
        unit = MEASURES.get(modifier)
        if unit is None and re.fullmatch(r"cup \([\d.]+ large eggs\)", modifier):
            unit = "cup"
        grams = fixed(row.get("gramWeight"), 10_000)
        if unit and row.get("amount") == 1 and grams:
            units.setdefault(unit, set()).add((modifier, grams))
    for unit, values in sorted(units.items()):
        if len(values) == 1:
            label, grams = next(iter(values))
            yield (unit, label, grams)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != ZIP_SHA256:
            parser.error("archive SHA-256 does not match the pinned SR Legacy ZIP")
        source.seek(0)
        with zipfile.ZipFile(source) as archive, archive.open(ZIP_ENTRY) as entry:
            foods = json.load(entry, parse_float=Decimal)["SRLegacyFoods"]

    excluded = Counter()
    rows = []
    seen = set()
    for food in foods:
        fdc_id, name = food["fdcId"], food["description"]
        if type(fdc_id) is not int or fdc_id <= 0 or fdc_id in seen:
            parser.error(f"unexpected or repeated FDC ID {fdc_id}")
        if food["dataType"] != "SR Legacy" or food["publicationDate"] != "4/1/2019":
            parser.error(f"unexpected dataset or FoodData Central record publication for {fdc_id}")
        seen.add(fdc_id)
        if fdc_id in DIARY_IDS:
            excluded["existing versioned diary food"] += 1
        elif not is_ingredient(food["foodCategory"]["description"], name):
            excluded["outside ingredient categories"] += 1
        elif not name or name.strip() != name or any(unicodedata.category(char) in {"Cc", "Cf"} for char in name):
            excluded["invalid description"] += 1
        elif (values := nutrition(food)) is None:
            excluded["missing or invalid nutrients"] += 1
        else:
            rows.append((fdc_id, name, *values, *(field for serving in servings(food) for field in serving)))

    args.output.write_bytes("".join("\t".join(map(str, row)) + "\n" for row in sorted(rows)).encode("utf-8"))
    print(f"Imported {len(rows)} of {len(foods)} records; excluded {dict(sorted(excluded.items()))}")


def is_ingredient(category, name):
    return category in CATEGORIES or (name.startswith(PANTRY_PREFIXES.get(category, ())) and "HERSHEY'S" not in name)


if __name__ == "__main__":
    main()
