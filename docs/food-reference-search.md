# Find a food by name

**Local Search** means searching the food references shipped on your NomNomCam server—not searching the
internet or asking an AI. In **Food lookup** or **Menu photo or text**, type a name, filling, preparation
or brand, then press **Search**. Typing does not send anything. On a menu photo, the extracted title uses
the same lookup after you explicitly read the photo.

**Auto · local catalog first** returns useful local names and aliases without inference. Optionally authorize
Ollama **for your next submitted search**: only if no close reference is found, the app requests one set of names
and automatically searches up to three distinct compatible terms in the same local catalog. Or choose **Try
alternate names automatically** after a weak result. You can cancel, retain your original query and results,
or ask for wording only and choose a synonym yourself. Alternate results identify the actual model and search
term; a matching suggested name is not an exact match to the original input. **Local catalog only** never asks
a model. None of these methods silently browses or logs food.

The chooser combines [prepared foods](fndds-catalog.md), [USDA ingredients](recipe-intake.md#bundled-usda-data),
[branded labels](branded-barcode-catalog.md) and individually sourced manufacturer labels. **Exact name**
means the reference title (brand-qualified for a packaged product) matched—not that a restaurant used that
recipe. **Similar reference** means an alternative you can inspect, not a match chosen for you. Compare
brand, filling and serving, then enter the amount actually eaten. Selecting a result does not save or log
a meal. If none fit, change the query or enter the label manually.

**Suggest other names** is optional: local Ollama by default, or an authorized GitHub Copilot text model.
GitHub starts with a **separate, blank public query**. Type the public wording or explicitly choose **Use this
search text**, then confirm the exact text and selected model for this request. Nothing is sent by copying.
Only that query goes to the selected model; no photo, draft, search history, tools or browsing.
It may use Copilot credits. No other model is tried on failure.
Neither a Gemini key nor an external nutrition service is required. Model output never supplies calories,
food IDs, piece weights, or source URLs.

On the signed-in menu, **Published source research → Google Search or optional Gemini research** is separate.
It opens with a blank public-food field, not the local search. Choosing this source does not send anything to Google.
The [USDA records / optional GitHub Copilot comparison](copilot-food-research.md) choice is independent: it checks local
capability first, requires fresh consent for USDA retrieval and again for a tool-free comparison of those records.
It is **not general web browsing**. Switching sources unmounts the previous one; neither changes catalog portions or the diary.

## Worked example: xiao long bao

The old typed menu filtered every result to literal name equality. The prepared-only lookup had no record for
`pork xiao long bao`; the bundled branded rows were then reachable only by exact barcode. The name chooser
recognizes `xiao long bao`, `xiaolongbao`, `小笼包` and `soup dumplings` as the **soup-filled dumpling**
dish. It preserves qualifiers rather than finding the words “dumpling” and “soup” in a chicken soup.

| Reference | What its published facts describe |
|---|---|
| [MìLà Classic Pork Xiao Long Bao](https://eatmila.com/products/classic-pork-xiao-long-bao) | Manufacturer label: **3 pieces / 75 g; 150 kcal, 14 g carbs, 7 g protein, 7 g fat**. |
| [LAOBAN pork soup dumplings](https://fdc.nal.usda.gov/food-details/2584783/nutrients) | USDA Global Branded; per 100 g and a 60 g label serving. No documented piece conversion in this snapshot. |
| [Good & Gather pork soup dumplings](https://fdc.nal.usda.gov/food-details/2678332/nutrients) | Different USDA packaged pork product; 85 g label serving. |
| [MILA chicken soup dumplings](https://fdc.nal.usda.gov/food-details/2608525/nutrients) | **Chicken**, not the MìLà classic pork label. |
| USDA FNDDS `fdc-2708708` | Broader steamed wonton/dumpling reference, in grams only; not a specific soup dumpling or restaurant portion. |

The pinned USDA file has two records under the exact reported brand `MILA`, neither with pork in the description.
MìLà is publisher of the linked numeric facts. The local snapshot `label-mila-classic-pork-xlb` v1 was
compiled and retrieved **2026-12-07**. The manufacturer did not supply a label publication date, so
`source.publishedOn` is null. Only numeric facts and the product name are recorded. The selected label is the sole basis
for mass, energy and all macros: one documented piece = 25 g. Four pieces = 200 kcal, 18.667 g carbs,
9.333 g protein, 9.333 g fat; ten = **500 kcal, 46.667 g carbs, 23.333 g protein, 23.333 g fat**. The server
scales the original 75 g serving directly and rounds once—not from rounded per-100 g display values.
This is an example **only if you select this product**. Do not use its piece weight for another brand.
Future changed labels must append an `(id, version)` and retain older versions; saved entries carry the
selected snapshot.

## Bounded retrieval and verification

Private `GET /api/v1/foods/references?query=…&limit=…` returns `{ matches: [{ food, kind, match, basis, brand? }] }`
with at most 30 choices, default 20, and the original blank-query defaults. Keep request URLs out of access
logs. Trusted prepared-only `/foods` and exact GTIN `/foods/barcode` keep their contracts. The separate
`POST /api/v1/inference/food-aliases` accepts only `{query}` and returns up to three short terms under the
normal authenticated, same-origin, bounded inference policy.

The name index covers all **241,334** supported products in the pinned USDA TSV. Its immutable word postings
point directly into the original UTF-8 bytes; only candidate rows are parsed into snapshots. GTIN/FDC lookup
has its own lazy code indexes and does not load the name index. No per-user query cache, background job,
database migration or external service. Each packaged retrieval intersects postings starting with the rarest
term, inspecting at most 8,192 offsets and decoding at most 128 matches; at most one more retrieval looks for
the dish without its qualifiers. Broad searches are not exhaustive; add a brand or other detail to narrow them.
Other local ranking uses normalized words, plurals, bounded one-edit known aliases, and dropping menu filler
or a trailing garnish while retaining original prepared matches. Brand/filling alternatives are never auto-selected.

On one Linux .NET 10.0.404 test host, in a fresh process, the first pork `xiaolongbao` query took **182 ms**
and retained **37.9 MiB** of additional managed memory. Median of ten warm calls: 3.37 ms pork `xiaolongbao`,
6.13 ms `Oreo sandwich cookies`, 4.21 ms `rice`, 1.96 ms `raw onions`, 1.50 ms an unmatched name.
This is a small synthetic timing sample, not a coverage or accuracy claim.

```sh
python3 tools/generate-branded-names.py --check   # offline; verifies decompressed postings against the shipped TSV
dotnet restore --locked-mode
dotnet test tests/NomNomCam.Core.Tests --no-restore --filter FullyQualifiedName~FoodReferenceTests
dotnet test tests/NomNomCam.Core.Tests --no-build --filter FullyQualifiedName~RealCatalogWarmLookups --logger 'console;verbosity=detailed'
```

The postings' uncompressed SHA-256 is `7cb6d5dac58d8e9b64ff0976ab6ea37303eda1c0be1dc065492389d218bed71a`.
Rebuild with the same script without `--check` after an intentional branded snapshot update. The original
[USDA release and barcode snapshot checksums](branded-barcode-catalog.md#reproduce-and-test) are unchanged.
