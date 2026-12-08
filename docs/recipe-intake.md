# Recipe intake and eaten portions

In **Add Meal → Recipe**, read one recipe's **title, explicitly stated serving count, and ingredient list**.
Take, upload or paste a clear still photo cropped to that list, paste up to 3,000 characters of text, or enter
ingredients manually. Read recipe is explicit; choosing a file only opens a local preview.
The model may misread a fact. Check the original list, including any unresolved amounts such as
“to taste,” and enter the actual batch measurements and number of portions made and eaten.

By default the private photo route uses `NomNomCam:AI:Routes:AnalyzePhoto` and
pasted text uses completion on the same local Ollama profile. There is no cloud
fallback. A signed-in user can explicitly select an available GitHub-hosted
model and confirm one request for the selected image or pasted text. This
doesn’t change ingredient search, review math or manual entry. See
[model choice and consent](photo-edit-w5.md#optional-github-hosted-models-and-comparisons).
The web picker [prepares one still locally](photo-edit-w5.md#which-still-is-selected).
The photo route accepts exactly one still JPEG, PNG or WebP
up to 10 MiB and 24 megapixels, strips encoded metadata, corrects orientation and re-encodes
at up to a 1,600-pixel long edge. It shares the existing account/host photo admission limits,
deadlines and cancellation. The versioned [`recipe-extraction.v1`](../contracts/schemas/recipe-extraction.v1.schema.json)
contract accepts at most 20 ingredients. It does not accept cooking directions, generated
nutrition, draft actions, extra fields or duplicate properties. Reported servings are not a
measurement of the batch and are not prefilled as the amount eaten or made.

Search and review are authenticated, no-store requests with no write to a recipe or a draft.
Ingredient search uses a JSON body to keep names out of request URLs. The app does not retain
the image, pasted text or extracted facts in storage. Clear recipe or close intake to release
the in-tab preview, cancel pending work and discard review state.

## References, measurement and rounding

The app suggests USDA references by name, never picks one automatically, and shows its source
and version. Pick the actual food and preparation (for example **raw** rice is not **cooked**
rice), or edit the name and search again. A gram, kilogram, milligram, weight ounce or pound
has a physical conversion. A cup, tablespoon or size has no universal conversion: the
specific selected reference must list the right measure, or you must weigh the ingredient.
Use manual per-unit nutrition for a label or ingredient you can measure but cannot match.
Blank values stay unknown; zero means known zero.

With four equal portions made and half of one eaten, the eaten share is `0.5 / 4 = 1/8` of
each measured ingredient. The API computes batch and eaten nutrition from the selected
reference and measured amount (or user-entered per-unit nutrition). This assumes the portions
have the same ingredient proportions. The app does not infer a cooked yield. Quantities and portion
counts must be positive, no greater than 10,000, and have up to three decimal places. Catalog
ingredients are bounded to 10,000 g each. Catalog mass rounds to the nearest milligram;
manual amounts round to the nearest thousandth of their entered unit. Halfway values round
away from zero. A positive amount that would round to zero remains unresolved. Diary math
rounds each nutrient for each row to a milligram (or a thousandth of a kcal) before totaling.
A missing row nutrient makes that total nutrient unknown, not zero.

Use reviewed portion returns only editable eaten ingredient rows to the caller's local draft,
with USDA IDs and versions for sourced rows. It does not save, replace other foods or log a
meal; complete any missing nutrition and use the normal confirmation flow separately. The
standalone `RecipeIntake({ disabled, onUse })` callback is the integration point for app
navigation and draft append; this branch deliberately leaves the shared diary editor unchanged.

## Bundled USDA data

- [USDA FoodData Central datasets](https://fdc.nal.usda.gov/download-datasets/) and the
  [pinned SR Legacy April 2018 ZIP](https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_sr_legacy_food_json_2018-04.zip).
  FoodData Central data is in the public domain and published under CC0.
- Source ZIP SHA-256: `0fe8ae486a2c8eb42cb96413f058deb51863a46c8fb8eeb4b1fb45006dd338ef`.
  The archive is named for the April 2018 legacy release; the FDC records report a publication
  date of April 1, 2019. Each app reference links to its FDC record.
- The 4,783-record TSV (456,717 bytes; SHA-256
  `37c5b4c7b6e9eae6d586d04931b56b0e8e01ed108c3c3a97d5aeaf98e6e92ba0`) includes ingredient
  categories and common pantry staples from other categories. It includes a household measure
  only when one unit has a single usable documented weight. Preparation stays in the USDA
  name; unsupported measures are omitted. Grams and the four per-100 g nutrients come from
  the source records. Existing
  [FNDDS prepared references](fndds-catalog.md) and previously versioned SR references remain
  available without changing the general catalog search.

Regenerate from a local copy of the exact official archive; nothing is fetched at run time:

```sh
python3 tools/generate-sr-ingredients.py FoodData_Central_sr_legacy_food_json_2018-04.zip \
  src/NomNomCam.Core/Recipes/sr-ingredients-2018-04.tsv
```

## Validation

```sh
dotnet restore --locked-mode
dotnet test tests/NomNomCam.Api.Tests --no-restore --filter FullyQualifiedName~RecipeApiTests
npm --prefix apps/client ci
npm --prefix apps/client run typegen:check
npm --prefix apps/client run typecheck
node tools/recipe-fixtures/run-local.mjs
```

The isolated browser harness builds a temporary Expo mount and uses the real API with
loopback-only synthetic SMTP and Ollama fixtures. It needs an installed Playwright browser
(`PLAYWRIGHT_BROWSERS_PATH` can point at an installation) and removes the mount after export.
It is not the Docker candidate release gate. To run the optional authorized real OCR/paste
test against an installed `qwen3.5:9b-q4_K_M` on `127.0.0.1:11434`, set
`NOMNOMCAM_TEST_RECIPE_OLLAMA=1` for the .NET command. It uses only an authored synthetic card.
