# Offline restaurant nutrition

**Add Meal → Restaurant** searches a snapshot of published U.S. menu listings.
Enter the restaurant and printed dish name/size, or a single phrase such as
`Cheeseburger Protein Style from In-N-Out in Kent, WA`. In a phrase, a
trailing city and U.S. state code (with or without the comma) is separate
from the chain. It does not select a branch. Known chain aliases are accepted.
An exact normalized restaurant and item title takes precedence. Partial dish
matches only suggest listings from the same chain, with their original variant
names; confirm a listing and its serving yourself. If an item or size is
missing, or the restaurant has changed the recipe, use manual nutrition from
the current restaurant. The separate [USDA FNDDS lookup](fndds-catalog.md) is a
generic historical reference, not an exact match to a restaurant meal.
The [offline public venue directory](public-venues.md) identifies possible
restaurant locations, not branch-specific nutrition or servings.

If no published listing matches, **Continue in Chat** opens an editable,
unsent description, keeping the whole phrase including sides and area. If
you already have a message, it stays as written. Nothing is sent until you
choose **Send** and approve any hosted request. Alternatively, edit **Local
food name** and **Search local references** for just one food. That search
uses only the installed catalog, not a model, public search or photo location.
For an unlisted burger, the broader comparisons start with a generic USDA
hamburger rather than a different chain’s item. Adding a comparison keeps the
stated restaurant and area as editable meal details, not as the food’s source.
It won’t overwrite existing details or select a branch.
For example, the Kent and Renton branches of Red Robin are in the venue
directory, not the restaurant nutrition snapshot. A USDA potato comparison
for steak fries is a generic estimate, and an 84 g Red Robin label serving
is a packaged product, not a restaurant serving. Neither establishes the
nutrition of a restaurant order.

Enter the number of listed servings actually eaten (for example `0.5`) and review the scaled nutrition.
The listing does not document a weight, so there is no grams conversion.
Choosing a listing adds nothing. In **Restaurant** or **Menu photo or text**,
enter the amount and choose **Add as a new food** only for a separate item.
If your draft has saved foods, use **Add or replace** to choose a single row
instead. **Check a published menu** in Photo or Chat already targets that row,
including for local alternatives. Apply or dismiss any working preview first,
and save manual edits before replacing a food. Replacing changes just that
food and portion, not its inclusion, other foods or the meal details. Saving
a draft still does not log the meal. Editable dish
name, restaurant and short description are optional notebook details. They do
not override the label. Edit them in Meal details; the description appears in
History and on the confirmed meal. Lookup runs locally on the NomNomCam server
without a model, third-party request, or saved search.

## Attribution and reproducibility

Data by [Snackly](https://caloaiapp.com/coach-score-index), licensed under
[Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/).
This is an adaptation of
[`coach-score-items.csv` at `c5f7089b534fc794e89ac612c8866d735080ada2`](https://github.com/liadeliyahu11/us-restaurant-nutrition-dataset/blob/c5f7089b534fc794e89ac612c8866d735080ada2/coach-score-items.csv)
(snapshot dated 2026-12-06; [upstream license](https://github.com/liadeliyahu11/us-restaurant-nutrition-dataset/blob/c5f7089b534fc794e89ac612c8866d735080ada2/LICENSE)).
The provenance flags reflect the compiler's reporting of published chain data,
not independent verification or today's live restaurant menu.

The generator keeps only the **1,545** `source=official,verified=yes` records
with complete numeric nutrients. It collapses two punctuation-only duplicates
with identical nutrient values and excludes two conflicting Coke rows with no
distinguishing size. The result is **1,541 versioned listings across nine
chains**: Arby's, Chipotle Mexican Grill, Culver's, Five Guys, In-N-Out Burger,
Panera Bread, Popeyes Louisiana Kitchen, Sweetgreen and The Cheesecake Factory.
The embedded TSV keeps only the published names, energy and three
macronutrients, converted to fixed-point values. The IDs are derived from
normalized chain and dish identities. It omits Coach Scores, tags and other
nonessential fields and is approximately 133 KiB.

From the repository root, to verify or regenerate the committed TSV:

```sh
curl -fsSLo coach-score-items.csv \
  https://raw.githubusercontent.com/liadeliyahu11/us-restaurant-nutrition-dataset/c5f7089b534fc794e89ac612c8866d735080ada2/coach-score-items.csv
python3 tools/generate-restaurant-catalog.py coach-score-items.csv --check
# Omit --check to regenerate. The raw CSV is not distributed with the app.
```

The importer checks the input SHA-256
`eb4f1f5e8699a47b8f9358322f6b26d9d8219c72ffd9ba85c7ef08ee47de4adf`.
The generated TSV SHA-256 is
`28be1ef30a97efb05e1e1fef591e7062026704aa578766c7f058cbcc4d28b440`.
Do not edit an already published food version. Keep old versions resolvable
for explicitly reused meals when adding a newer snapshot.

## Integrating the client intake

Mount `RestaurantIntake` from `apps/client/src/restaurant-intake.tsx` within an
authenticated diary editor. It shares `ReferenceDestination` with `MenuIntake`.
Pass the current rows and `onAdd(items, title?, metadata?)` for standalone
lookup, or a single `row` for a replacement-only lookup. `onReplace(id, item)`
uses that ID to change the catalog choice and amount, retaining the original
row and group. `onDescribe` stages text only. Neither lookup saves or confirms
a draft. Document conversion serializes the food ID, version and portion,
not client-side nutrition.
