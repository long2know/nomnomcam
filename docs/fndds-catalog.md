# USDA prepared-food references

The offline diary catalog includes **1,598** prepared-dish records from
USDA FoodData Central’s **FNDDS 2021–2023** survey release (2024-10-31).
These describe generic foods as consumed. They do not identify a restaurant’s
recipe, validate a visual guess, or establish the weight of someone’s serving.
For raw and pantry ingredients, see the separate [recipe reference data](recipe-intake.md#bundled-usda-data).
Search returns choices; only an explicit food ID and version select a catalog
snapshot. The five existing SR Legacy snapshots are independent of this import.

## Provenance

U.S. Department of Agriculture, Agricultural Research Service, Beltsville Human
Nutrition Research Center. [FoodData Central](https://fdc.nal.usda.gov/),
accessed 2026-12-07. The data are public domain
([CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)).

- [USDA download index](https://fdc.nal.usda.gov/download-datasets/) and
  [pinned FNDDS JSON ZIP](https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_survey_food_json_2024-10-31.zip)
- ZIP SHA-256: `dfb06ae7ddc397ccd570b91c14b75438ab2ba39f64f22d321f61d4a52a77f3eb`
- [USDA FNDDS documentation](https://www.ars.usda.gov/ARSUserFiles/80400530/pdf/fndds/2021_2023_FNDDS_Doc.pdf):
  Appendix G defines the per-100 g edible basis; Appendices I and K list the
  food categories and nutrient identifiers.

The generator takes the **Mixed Dishes** categories in Appendix I, not the
branded-food database, raw ingredients, drinks, or other survey categories.
Of 5,432 survey records, 3,833 are outside these categories and have complete
nutrients, and one lacks a published nutrient profile (human milk). None of
the 1,598 Mixed Dishes records failed validation.

Only the published `amount`s for FDC energy **1008** (kcal), carbohydrate by
difference **1005**, protein **1003**, and total lipid **1004** (g) are used.
The pinned JSON has one energy field (1008), not alternate Atwater fields
2047/2048. Each amount must be present once, have the right unit, be finite and
nonnegative, and fit exactly in thousandths (no rounding or zero filling).
The import checks for unique FDC IDs, the pinned release date and type,
nonblank descriptions without control characters, and at least one named
positive gram portion other than “Quantity not specified” (code 90000).

FNDDS household portion estimates are **not** converted to app units. In the
diary, use `g` (1,000 mg per gram) and enter a measured weight. The food name
is USDA’s description, including any stated preparation; the separate
`preparation` field is empty rather than inferred. Use `source.url` and the
numeric part of `foodId` to locate the original record in the pinned archive.

## Reproduce the embedded resource

Use Python 3.11+ from the repository root. Download only the public ZIP; the
generation step itself is offline and verifies its SHA-256 before parsing.

```sh
mkdir -p .fndds-import
archive=.fndds-import/FoodData_Central_survey_food_json_2024-10-31.zip
curl --fail --location 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_survey_food_json_2024-10-31.zip' --output "$archive"
python3 tools/generate-fndds-catalog.py "$archive" .fndds-import/fndds-2021-2023.tsv
cmp .fndds-import/fndds-2021-2023.tsv src/NomNomCam.Core/Diary/fndds-2021-2023.tsv
```

The resource is 123,070 bytes of UTF-8 TSV with LF endings, sorted by numeric
FDC ID: ID, official description, milli-kcal, carbohydrate mg, protein mg and
fat mg. Its SHA-256 is `f87053c0505f46db8efd85a2a4829496e14b7807781b9a3d2f56dbb5be8af43b`.
Delete the download and scratch output after verifying. The build embeds only
the committed TSV and does not need the archive, Python, or network access
for catalog data. Do not edit an already published food version when adding
future releases.
