# Diary v1

The paths below are relative to the application mount, e.g. `/nomnomcam`. Every
route requires an authenticated account. POST, PATCH and DELETE use W1's same-Origin and
`X-CSRF-Token` rules. No request selects an owner. The [OpenAPI v1 document](../../../contracts/openapi.v1.json)
generates [`apps/client/src/generated/types.gen.ts`](../../../apps/client/src/generated/types.gen.ts)
with `npm --prefix apps/client run typegen`.

| Method and path (under `/api/v1`) | Input | Success |
|---|---|---|
| `GET /foods` | `query` (optional text, at most 120 characters), `limit` (1–30, default 20) | `200 { foods: Food[] }` |
| `GET /foods/references` | Same query/limit; offline search by name, brand, or dish alias | `200 { matches: [{ food, kind, match, basis, brand? }] }`, explicit choice only |
| `POST /inference/food-aliases` | `{ query }` (max 120 chars), explicit local or authorized hosted model | `200 { terms: string[] }`, up to three search terms; never nutrient facts |
| `POST /restaurants/lookup` | `{ restaurant, dish }` or `{ query }` with `dish from restaurant`; no query string | `200 { match, foods: Food[], hasMore }`, read-only |
| `GET /drafts` | Optional `cursor`, `limit` (1–50, default 20) | `200 { drafts: DraftSummary[], nextCursor }` |
| `POST /drafts` | `DocumentInput` | `201 Draft`, mounted draft URL in `Location` |
| `GET /drafts/{draftId}` | — | `200 Draft` |
| `PATCH /drafts/{draftId}` | `{ expectedRevision, document: DocumentInput, proposalToken? }` | `200 Draft`, incremented revision |
| `DELETE /drafts/{draftId}` | `?expectedRevision=N` | `204` |
| `POST /drafts/{draftId}/confirm` | JSON `{ expectedRevision }` or multipart `baseRevision` + `image`; `Idempotency-Key` header | `200 { mealId, version }`, including on a replay |
| `GET /diary` | Optional `date` (`YYYY-MM-DD`, defaults to today in the account's zone), `limit` (1–50, default 20) | `200 { diaryDate, timeZone, mealCount, totals, meals: MealSummary[], nextCursor }` |
| `GET /meals` | Optional inclusive `from` and `to` (`YYYY-MM-DD`), `query`, `cursor`, `limit` (1–50, default 20) | `200 { meals: MealSummary[], nextCursor }` |
| `GET /meals/{mealId}` | — | `200 Meal` |
| `GET /meals/{mealId}/photo` | — | `200 image/jpeg`, `404` if no owned photo |
| `PUT /meals/{mealId}/photo` | Multipart `image` only | `204`, attaches or replaces |
| `DELETE /meals/{mealId}/photo` | — | `204`, removes photo only; `404` if no owned meal |
| `GET /meals/{mealId}/similar` | — | `200 { meals: MealSummary[] }` (up to five, not including the selected meal) |
| `POST /meals/{mealId}/edit-draft` | `{ expectedVersion }` | `201 Draft`, mounted draft URL in `Location` |
| `POST /meals/{mealId}/repeat-draft` | `{ expectedVersion }` | `201 Draft`, mounted draft URL in `Location` |
| `DELETE /meals/{mealId}` | `?expectedVersion=N` | `204` |

`Draft = { draftId, revision, expiresAtUtc, correction, document }` where
`correction` is `null` or `{ mealId, expectedVersion }`.
`DraftSummary = { draftId, title, diaryDate, expiresAtUtc, isCorrection }`.
`Meal = { mealId, version, confirmedAtUtc, document, hasPhoto }`.
`MealSummary = { mealId, version, title, eatenAtUtc, entryTimeZone, diaryDate, totals, knownSubtotal?, hasPhoto }`.
`hasPhoto` is a boolean existence flag, not an image URL or image data.
IDs are opaque strings. Versions and revisions start at 1.

### Draft editor

`GET /drafts` lists this account's saved drafts with at least one food row,
including excluded rows. It skips expired, discarded and confirmed drafts and
corrections whose confirmed meal was changed or deleted. Most recently saved
comes first (descending expiry, then draft ID). Pass `nextCursor` unchanged to
continue the same account's list; null means the end. This list is separate
from the confirmed diary and never counts toward totals. A signed review's
15-minute lifetime does not change the seven-day draft lifetime.

`DocumentInput = { title, eatenAtUtc, diaryDate, items, assumptions?, questions?, metadata? }`.
`eatenAtUtc` is ISO 8601 with `Z` or `+00:00` and up to seven fractional digits.
`diaryDate` is the selected local `YYYY-MM-DD`; it must match the instant in the
entry time zone. The server captures the account's IANA zone at create time
and keeps it through drafts, confirmations and corrections. Travel or account
settings changes affect the current Today date, not prior entries.

`metadata` optionally stores `dishName` (160 characters), `restaurantName`
(120), and `description` (240), independently of the catalog label. Omit
`metadata` or send `null` to preserve it on edit; an object replaces it and
`{}` clears it. Blank fields are dropped. Older documents need no migration.
Meal detail JSON, correction drafts and signed proposals carry the metadata;
history summaries link to the full confirmed document. The application copies
saved details into proposals without sending them to the inference provider.

An item input is `{ id?, included, portion: { quantity, unit }, name?, foodId?,
foodVersion?, manualPerUnit?, groupId?, groupRole? }`:

- Catalog: send `foodId` and `foodVersion`, not `name` or `manualPerUnit`.
  The selected version's listed unit is required. Names, weights, nutrition and
  source are computed by the server.
- Direct entry: send `name` and `manualPerUnit`, not `foodId` or `foodVersion`.
  Enter nutrition per one specified unit; use quantity `1` and unit `portion`
  to enter the full portion exactly as written. Other units don't imply weight
  except `g`. Missing/`null` nutrition fields mean unknown; numeric zero is known.
- An included whole (`groupRole: "whole"`) cannot be counted with an included
  component (`"component"`) of the same `groupId`. A group has at most one whole.
- Omit `id` for a new item; reuse the ID returned by the draft for an existing
  item. `PATCH` replaces the editable document in full; omit removed items.
- A draft can have up to 100 items. Portion quantity is positive, up to 10,000,
  at most three decimal places. Each manual per-unit field is 0–100,000,000 or
  unknown. Titles, manual item names and units are limited to 120, 160 and 32
  characters; assumptions and questions each accept up to 12 strings of up
  to 200 characters. Group IDs accept 1–64 ASCII letters, digits or `._-`.

The returned `document` has `{ title, eatenAtUtc, entryTimeZone, diaryDate, items,
assumptions, questions, totals, knownSubtotal?, metadata? }`. Each returned item is
`{ id, name, included, portion, weightMg, groupId, groupRole, food, manualPerUnit,
nutrition, origins }`; inapplicable values are `null`. `nutrition`, `totals`
and non-null `manualPerUnit` have `{ kcalMilli, carbsMg, proteinMg, fatMg }` in
thousandths of kcal and milligrams. Included unknown values make that field of
the total unknown; excluded items don't contribute. Confirm requires at least
one included item, not complete nutrition. `{ quantity: 1, unit: "unspecified" }`
records an unmeasured amount, not one serving.

On an incomplete document, meal summary or diary day, `knownSubtotal` adds each
known nutrient from included foods, including partial rows. For example, an
entered zero and an unknown protein give `totals.proteinMg: null` and
`knownSubtotal.proteinMg: 0`; if neither food has known protein, both are null.
A complete meal or day omits `knownSubtotal`; an empty day still totals zero.
Day totals and subtotals include all confirmed meals on that day, not only the
current page. Correcting a meal replaces its contribution.

`origins` has `name`, `portion`, `included`, `group`, `kcalMilli`, `carbsMg`,
`proteinMg` and `fatMg`: each is `{ kind, pinned }`. Kinds are `manual` / pinned,
`catalog` / unpinned, `unknown` / unpinned and `estimated` / unpinned. These are
server-owned output fields. Optionally PATCH an exact
[local inference proposal](../../../docs/inference-w4.md) with its opaque
`proposalToken` to retain its server-issued IDs and estimate provenance.
An ordinary PATCH preserves estimate origins on unchanged fields. Saving a
proposal or opening a correction never logs intake; only confirm does.

### Offline catalog

The [ranked reference chooser](../../../docs/food-reference-search.md) is separate from `/foods`
and exact GTIN lookup. Manufacturer snapshots can include a directly published `nutritionPerServing`
and `nutritionServingWeightMg`; only the selected product's documented units may scale that serving.
`source.retrievedOn` dates the label capture. An unknown publication date is `null`, not the retrieval date.

`Food = { foodId, version, name, preparation, per100Grams, servings, source }`.
`servings[] = { unit, label, milligramsPerUnit }`.
`source = { publisher, dataset, publishedOn, url }`. The catalog includes USDA
[FNDDS 2021–2023 prepared dishes](../../../docs/fndds-catalog.md) as versioned
references for measured grams (`g`). A name search is case-insensitive,
accepts punctuation and rearranged words, and ranks closer names ahead of looser
matches. A blank query keeps the original shortlist. Results are choices, not
automatic substitutions for unknown nutrition or exact matches to a meal.

The five SR Legacy snapshots retain their published nutrients and measured
portions (2019-04-01). They represent the stated preparation, not a density
conversion for the raw or homemade equivalent:

| FDC ID | Preparation | Published cup weight |
|---|---|---|
| [168878](https://fdc.nal.usda.gov/food-details/168878/nutrients) | Cooked enriched white long-grain rice | 158 g |
| [172421](https://fdc.nal.usda.gov/food-details/172421/nutrients) | Lentils, cooked without salt | 198 g (tablespoon: 12.3 g) |
| [173757](https://fdc.nal.usda.gov/food-details/173757/nutrients) | Chickpeas, cooked without salt | 164 g |
| [172097](https://fdc.nal.usda.gov/food-details/172097/nutrients) | Canned chili con carne with beans | 242 g |
| [174530](https://fdc.nal.usda.gov/food-details/174530/nutrients) | Ready-to-serve reduced-sodium minestrone | 245 g |

Catalog weight is quantity multiplied by documented mg per unit, rounded once
to mg. Each nutrient is rounded once per item, half away from zero, at the
catalog weight or manual quantity before summing. Source records are copied
into snapshots; do not edit an already published food version. The W0
illustrative rice fixture remains unchanged and is independent of the USDA data.

The separate [restaurant catalog](../../../docs/restaurant-catalog.md) returns
`exact`, `candidates`, or `no_match`; candidates are from the same recognized
chain, never an automatic substitution. Lookup text is passed in the request
body, not a URL, and lookup does not write anything. A restaurant `Food` has
`restaurant`, `nutritionPerServing`, `per100Grams: null`, and a single
`listed_serving` unit with `milligramsPerUnit: null`. `source` includes the
compilation's license and immutable revision. The server scales all four
nutrients directly by listed-serving quantity, rounds as above, and leaves
`weightMg` null. It resolves food ID and version itself and retains the
authored snapshot across correction and confirmation.

### Saved dishes and reuse

History search matches all supplied whole words across the confirmed meal
title, included item names, and the included catalog items' publisher,
dataset, and restaurant when present. Optional saved `metadata.dishName`,
`metadata.restaurantName`, and `metadata.description` are also searched; older
snapshots can omit `metadata`. For example, `lemon chickpeas` can find
`Lémon Bowl` with an included `Chickpeas` item. Punctuation separates words;
matching ignores case, accents, repeated words, and term order. The query accepts
up to 120 characters and eight distinct words; blank means no search. IDs,
source URLs, excluded ingredients, draft notes, and unconfirmed meals are
not searchable. Avoid retaining query strings in any reverse-proxy access logs.

Similar saved dishes come only from the same confirmed diary. Matching uses a
specific restaurant listing, a saved restaurant and dish name, a single
catalog food identity, or a specific title and the same included ingredient
identities. Generic titles such as “Meal from photo” do not match without an
explicit dish name. Different restaurant listings are kept separate. Results are
suggestions, not evidence that portions or recipes are identical.

**Use again** requires the latest meal version; reload a stale entry before
retrying. It copies the confirmed portions, nutrition, included choices,
catalog snapshots and any saved dish metadata into a separate draft with new
IDs. The new draft uses the current instant and the account's current time
zone. It has no correction target, photo, or prior inference notes and does
not call a model. Only explicit confirmation logs it as a new meal. Neither
editing the draft nor confirming it alters the source meal.

### Confirm, errors and paging

Use one idempotency key per intended `(draftId, expectedRevision)`; keys have
1–128 characters from `A-Z a-z 0-9 . _ : -`. A lost response can be retried:
the account/key pair replays its original `{ mealId, version }`, even after a
later correction or deletion. It cannot retrieve meal contents. Read the
current detail separately with `GET /meals/{mealId}`. A second key with the
same consumed draft and revision replays that same outcome; it doesn't create
another meal. A key reused for another intent is `409 idempotency_conflict`.
A failed mutation does not reserve the key. Corrections can only replace the
version they were opened against.

For an explicit Keep photo confirmation, send `multipart/form-data` with one
positive integer text field `baseRevision` and one `image` file part. In a
browser send `FormData` and let the browser supply the content type and boundary.
Generated TypeScript exposes the multipart fields as `DiaryDraftPhotoConfirmationV1`;
`ConfirmDiaryDraftData["body"]` still describes the JSON form.
The photo and confirmed revision commit together. Invalid photo input does not
log the meal or reserve the key. A valid replay does not add, replace or restore
the photo even if its payload differs. JSON confirmation keeps no new photo and
leaves any existing photo alone when confirming a correction.

Module errors are `application/problem+json` with `{ type, title, status, code,
requestId, detail? }`. Malformed input is `400` (`invalid_request`,
`invalid_idempotency_key`, `invalid_search_query`, `invalid_cursor` as applicable); invalid diary
content is `422 invalid_diary`. Ordinary diary write bodies require a JSON content type
(`415 unsupported_media_type`) and are capped at 256 KiB (`413 request_too_large`).
A missing, discarded, expired or unowned
resource is `404 not_found` (a confirm receipt is the exception for a consumed
draft). Stale writes use `409 draft_revision_conflict` or
`409 meal_version_conflict`. If SQLite's bounded lock wait is exhausted, a
mutation may return `503 diary_busy` and `Retry-After: 1`; retry confirmation
with the same key.

History sorts by stored diary date, UTC instant, then meal ID, descending.
The `from` and `to` bounds are inclusive; pass both as the same date for one day.
Pass `nextCursor` unchanged with the same bounds and normalized search terms;
null means the end. Date-only cursors still work without search.
The diary response includes totals/count for the chosen day, not just the page.
Use its `nextCursor` with `/meals?from=<diaryDate>&to=<diaryDate>` for the
remaining summaries. Newer inserts don't shift the continuation; a correction
that changes its ordering fields can move a row across pages. Private responses
are `Cache-Control: private, no-store`.

### Kept photos

Only explicit multipart confirmation or `PUT /meals/{mealId}/photo` retains
an image. Selection, analysis, chat, opening a correction, and reusing a past
meal never copy one into a new entry. Retention never sends an image to Ollama
or a remote provider; it can index the kept JPEG using the in-process CPU
encoder. Photo-only updates don't change meal versions or nutrition data.

Upload one still JPEG, PNG or WebP (up to 10 MiB and 24 megapixels; multipart
body up to 10 MiB + 8 KiB). Upload and sanitation have a 30-second budget.
The server decodes, orients and re-encodes the pixels into a JPEG (longest
edge at most 1600 pixels, encoded size at most 2 MiB), without retaining the
original, filename or metadata. Malformed multipart returns `400`, unsupported
image types `415`, damaged images `422`, size limit violations `413`, and
upload timeouts `408`. The authenticated owner gets the JPEG with
`Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.

Authenticated `POST /meals/photo-matches` accepts one multipart `image` under
the same limits. It returns `{candidates:[{mealId,title,diaryDate}]}` (up to
three possible repeats, most similar first) or `{candidates:[]}` when there is
no strong match in the indexed photos. An unavailable encoder returns `503
photo_matches_unavailable`, not a no-match result. The request creates no
draft, meal, photo or saved feature; a candidate is not a recipe or portion
estimate. See [model, limits and benchmark](../../../docs/photo-matching.md).

### Hosting and storage

The host registers `services.AddDiary(sp => sp.GetRequiredService<NomNomCamDatabase>().ConnectionString)`,
awaits `app.Services.MigrateDiaryAsync()` after W1 enables WAL and migrates
identity, then calls `app.MapDiaryEndpoints()` with W1's authentication,
authorization and CSRF middleware in place. The route module uses
`ClaimTypes.NameIdentifier` and `IdentityClaims.TimeZone` (`nomnomcam:time_zone`).

One file (`nomnomcam.db`), separate EF history (`__diary_migrations`), foreign
keys enabled per diary connection and a five-second maximum SQLite timeout.
The diary migration references but never creates W1's `accounts` table. All
private rows cascade on account deletion. Non-deferred write transactions
serialize revision/receipt reads and updates with SQLite's single writer;
reads use WAL, with a deferred snapshot for a diary day's aggregate and page
or a similar-dish reference and its matches. Text search and similar-dish
queries use the owner/date index and filter snapshots before returning a
limited page; no search table or migration is needed.
The indexed live meal row holds the current confirmed snapshot and totals.
`PartialMealNutrition` makes the four total columns nullable; existing complete
meals require no recalculation. A downgrade to the old non-nullable schema is
refused if it would replace an unknown with zero. Use the pre-upgrade backup
for an image rollback.
One optional JPEG lives in `diary_meal_photos`, tied to the meal by a composite
owner/meal foreign key. `diary_meal_photo_embeddings` has a composite foreign
key to that photo and an owner/model-version index. Removing the photo,
deleting the meal, or deleting its account (including offline replay) also
removes the feature row. See [encrypted backup and restore handling](../../../docs/operations.md#cold-backup-deletion-ledger-and-restore).
The only retained confirmation data is opaque IDs, keys and revisions/versions,
for exact retries while the account exists. Row deletion doesn't scrub old
backups or forensic copies of the SQLite files.

Abandoned drafts become inaccessible exactly seven days after the last save;
an hourly indexed cleanup physically removes expired rows. The cleanup logs
SQLite error codes, not draft contents. File-backed route tests isolate diary
behavior, while production-host tests use real W1 sessions, account deletion
and antiforgery with a synthetic mailbox.
