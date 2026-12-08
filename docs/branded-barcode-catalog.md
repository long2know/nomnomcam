# Packaged food barcode lookup

In the private web notebook, **Add Meal → Barcode** reads UPC-A, UPC-E, EAN-13, and EAN-8 from a live
camera frame or a JPEG, PNG, or WebP image. It decodes on-device with pinned
ZXing; it does not use a model, native `BarcodeDetector`, or a remote decoder.
The camera is opt-in. Tracks and photo object URLs are released on completion,
cancel, or leaving the reader. If camera access is unavailable, upload or
paste a barcode photo, or type the digits. Typed GTIN-8, UPC-A, EAN-13, and GTIN-14 are supported; a
scanned UPC-E is expanded to UPC-A, not interpreted as an EAN-8.

When you select **Find product**, the client sends only the check-digit-validated, zero-padded GTIN to the
same-origin, authenticated `GET /api/v1/foods/barcode?code=…` endpoint. The
server validates it again and returns a private, non-cacheable exact match or
`match: null`. There is no third-party lookup, image upload, inferred match,
or write to a draft or the diary. As for private food search, reverse proxies
should not log private request URLs (the repository's example disables their
access logs). Use [Food lookup by name or brand](food-reference-search.md) or enter the label manually if the
barcode has no supported match.

The card shows the product, brand, source, FDC ID, and the four published
nutrient values on a **per 100 g** basis. Enter the amount eaten in grams or
choose the product's published gram-based label serving and enter the number
of servings (including fractions). For example, 0.5 of a 34 g label serving
means 17 g. No amount defaults to a serving or package size. **Use in draft**
adds one editable local item. Saving the draft computes the nutrition
server-side from the selected version and weight; logging requires separate
confirmation. The native shell has no private API transport yet and directs
users to the web notebook or manual entry.

## What is bundled

USDA Agricultural Research Service, [FoodData Central](https://fdc.nal.usda.gov/),
Global Branded Food Products Database (GBFPD), **2026-10-29** release, under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). See the
[USDA release list](https://fdc.nal.usda.gov/download-datasets/) and
[GBFPD basis and derivation documentation](https://fdc.nal.usda.gov/GBFPD_Documentation/).
The brand field uses the reported brand name, or the brand owner if absent.
The publication date and `fdc-<id>` point to the exact USDA record, not a
mutable barcode alias. Keep existing `(foodId, version)` identities when
updating the index. The diary already stores the full selected snapshot and
reuses it for subsequent edits of that item.

Of **434,001** release records, **421,218** list the U.S. market and
**409,310** have an eligible GTIN, FDC ID, and publication date. There are
**241,334 unique supported GTINs** in the bundle across food categories,
including branded cereals, cookies, frozen foods, and imported products sold
in the U.S. It is not complete coverage. Of the eligible codes excluded:

| Reason | Codes |
|---|---:|
| Not gram-based (includes mL and unknown units) | 57,833 |
| Nutrition not directly calculated from a label serving (`LCCS`), or inconsistent zero | 98,770 |
| Missing or out-of-range value, or wrong nutrient unit | 8,402 |
| Discontinued | 1,563 |
| Missing product or brand | 1,126 |
| Duplicate nutrient field | 221 |
| Invalid gram serving | 61 |

The generator resolves duplicates on normalized GTIN by latest publication,
then modification date, availability date, and FDC ID. It omits a code rather
than falling back to an older label when its latest record is unsupported.
It accepts a positive gram (`g`/`GRM`) serving and exactly one complete value
each for energy (FDC 1008, kcal), carbohydrates (1005), protein (1003), and
fat (1004) in grams. Both the serving label and standardized values must be
numeric, with `LCCS` serving derivation; it does not accept %DV-only estimates.
Missing information is not zero. Published numeric zeros are retained; units
are rounded half up to thousandths when needed. The normalized values retain
USDA's label rounding. There is no mL-to-gram or density guess, and generic
FNDDS foods cannot match a barcode.

## Reproduce and test

The canonical packaged label data is `src/NomNomCam.Core/Diary/branded-us-2026-10-29.tsv.gz`
(6,996,708 bytes compressed, 29,013,953 bytes UTF-8 TSV). Rows are sorted by
GTIN and contain the canonical GTIN, FDC ID, publication date, label serving
milligrams, energy milli-kcal, carbohydrate/protein/fat milligrams, name, and
brand. The ZIP is not shipped or used at startup. The generator streams the
JSON member record by record without unpacking it, uses a transient in-memory
index, and emits deterministic gzip (empty filename, fixed timestamp).

- Source ZIP SHA-256: `149e0bce3477e90953d90b65b1af69b16407bfadc86926a9f4e16ba7dc227f4e`
- Bundled gzip SHA-256: `6d11320f8c1d79ec45a5c8744bf8efb34f9d929967ca04600db18aca72779afa`

```sh
mkdir -p artifacts/branded
archive=artifacts/branded/usda-branded-2026-10-29.zip
curl --fail --location 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_json_2026-10-29.zip' --output "$archive"
python3 tools/generate-branded-catalog.py "$archive" --check
python3 -m unittest discover -s tools -p test_generate_branded_catalog.py
dotnet restore --locked-mode
dotnet build --no-restore
dotnet test --no-build --filter FullyQualifiedName~BarcodeApiTests
```

The byte-for-byte reference was generated with Python 3.14.4 and zlib 1.3.1.
From `apps/client`, run `npm ci`, then install the pinned Playwright engines
as in the [client instructions](../apps/client/README.md).
Run `npm run test:barcode` for Chromium and
`NOMNOMCAM_TEST_BROWSER=webkit npm run test:barcode` for WebKit. These tests
use a test-only Expo entry, synthetic local mail and generated barcode
fixtures, and the real loopback API with isolated storage. No Docker,
production account, `.env`, or public test route is used.
