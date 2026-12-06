# Local photo model qualification

The W6 holdout and scorer are ready. **No model has been measured or qualified.**
Use them after the local provider and single-item correction are available.
This is a release check for estimates, not a medical accuracy claim.

## Frozen holdout and attribution

The [manifest](../tools/model-qualification/manifest.json) lists the 20 preselected
IDs, totals, full component names and masses, one correction per dish, and the
GCS object generation, byte length, and SHA-256 of every original overhead
`imagery/realsense_overhead/<dish_id>/rgb.png`. Inputs are from **Nutrition5k:
Towards Automatic Nutritional Understanding of Generic Food**, Quin Thames,
Arjun Karpur, Wade Norris, Fangting Xia, Liviu Panait, Tobias Weyand and Jack Sim
([CVPR 2021](https://arxiv.org/abs/2103.03375)),
[dataset documentation at `c1f80d7`](https://github.com/google-research-datasets/Nutrition5k/tree/c1f80d7227568cd2e3e8dd6ea214f6b08d5cccf1),
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The manifest selects and reformats labels and adds rounded correction masses;
the photos are unmodified and are not distributed here. Preserve the authors,
source and license links, and indicate any changes when reusing the data.

Selection used only the pinned public `depth_test_ids.txt` and dish metadata,
before any model output. In these objects all 507 depth-test IDs are in Cafe 1;
none are in Cafe 2. The headerless CSVs have six leading fields, then seven per
ingredient (no separate ingredient-count field). Eligible plates have at least
150 kcal and 150 g in the source totals. Each stratum is filled with the first
five eligible IDs by ascending `SHA-256("nomnomcam-nutrition5k-v1:" + dish_id)`
(ID breaks a tie), in this order:

| Stratum | Ingredients of at least 15 g | Plates |
|---|---:|---:|
| Paired | 2 | 5 |
| Composed | 3 | 5 |
| Mixed | 4–5 | 5 |
| Complex | 6+ | 5 |

Skip an ID if its sorted set of substantial ingredient IDs is already selected,
or its capture timestamp (the dish ID suffix) is within less than 30 minutes of
any selected plate, to reduce near-duplicate incremental scans. This keeps both
simple combinations and multi-ingredient plates, not just isolated foods. The
references are dataset nutrition estimates from weighed ingredients and recipe
annotations, not lab measurements. The cafeteria selection and standardized
camera are not representative of all meals or phone photos; the original test
split does not establish that a candidate model never saw these public images.

## Verify or fetch

From the checkout, with Python 3.9+ (standard library only):

```sh
python3 -B -m unittest discover -s tools/model-qualification -p 'test_*.py' -v
python3 -B tools/model-qualification/fixtures.py verify-sources
python3 -B tools/model-qualification/fixtures.py verify-images
```

All six tests passed. Verification reproduced the labels and selection for 20
depth-test dishes and verified all 20 PNGs (8,113,348 bytes) without retaining files. `verify-sources`
checks exact generations/lengths/hashes of the three source objects and refuses
label or selection drift. `verify-images` checks the same pins for the fixed
photo URLs and discards the bytes. Both use direct HTTPS with no credentials or
redirects, size caps and timeouts. Do not substitute files if a pin fails.

Only for a local evaluation, create a **new** cache directory outside the
checkout (the parent directory must exist):

```sh
python3 -B tools/model-qualification/fixtures.py fetch ../nomnomcam-qualification-cache-proof
# After evaluation, remove only this disposable cache:
rm -- ../nomnomcam-qualification-cache-proof/dish_*.png
rmdir -- ../nomnomcam-qualification-cache-proof
```

The fetch command writes nothing until all 20 pins verify. Its 20 cached
filenames and hashes were independently rechecked and the test cache removed.
Keep the photos out of version control, app/container builds, and CI artifacts.
Do not use user photos, credentials, or remote inference services for this run.

## Record one paired observation per dish

1. Use one fixed local Ollama configuration and visit every dish in manifest
   order. Record the SHA-256 of the PNG actually submitted (`photo_sha256`).
   Supply the image only; do not share the manifest, written labels, or meal
   totals with the model. Time from submission to the initial usable draft
   (`before.elapsed_ms`), and record its actual rows with stable item IDs.
2. The target is fixed in the manifest: largest measured ingredient by grams,
   with lowest ingredient ID breaking ties, rounded to the nearest whole gram
   (halves up). Identify it using row names/identity, **not estimates or errors**.
   If the target is missing or ambiguous, or cannot be addressed as one stable
   row, record `unresolved`; do not choose a fallback. Send only the prescribed
   grams for that row through one portion correction. Time the correction from
   submission to the updated usable draft (`after.elapsed_ms`), capture its rows,
   and make no other edits. Do not retry or replace cases to improve scores.
3. Annotate each captured row's `reference_id` by food identity, not grams or
   nutrient estimates. Obvious synonyms can match; a compound row matches at
   most one recorded component, not all its constituents. Match each reference
   at most once per stage. For duplicate predictions, only the first matching
   row in the captured order can match; mark additional or other unmatched
   predictions `null`. References without a match are missing; rows with `null`
   are spurious. This counts all annotated components, some not visible
   individually, so these counts are descriptive, not promotion gates.

The [synthetic input](../tools/model-qualification/synthetic-observations.json)
and [its report](../tools/model-qualification/synthetic-report.json) are invented
examples, **not** model quality or timing evidence. For an actual run use
`schema_version: 1`, `mode: "local_ollama"` and a `run` object with nonempty
`app_revision`, `ollama_version`, `model`, `model_digest` (`sha256:<64 lowercase
hex>`), `hardware`, and `settings` strings. Include reproducible model/config
and timing conditions in `settings`. This is operator-recorded provenance, not
proof that the scorer can verify where a model ran.

Use the example shape for each `ok` observation, keeping all proposed rows,
including spurious ones, and their actual grams, kcal and macro grams. Use
`offline`, `unresolved`, `malformed`, or `incomplete` with a `reason` if the
attempt failed. Include `before` with its verified photo hash if a complete
initial draft was captured. Do not enter zeros for missing measurements.

```sh
python3 -B tools/model-qualification/score.py \
  tools/model-qualification/synthetic-observations.json
```

`score.py` does not use the network. Its JSON lists each of the 20 expected
dishes with a status/reason and any valid stage metrics. Absent dishes or
required fields are incomplete; duplicate dish rows, hash mismatches and invalid
values are malformed. Unexpected rows or invalid run metadata are listed in
`input_issues`. The summary compares only the same complete, valid pairs and
is null per stage when there are none. Each estimate is the sum of all draft
rows; calorie APE is `100 × |estimate − reference| / reference`. It reports
median and nearest-rank p90 (`ceil(0.9 × n)`), macro absolute errors per dish
and their mean in grams, and median/p90 elapsed milliseconds per phase.
Unrelated mutations count any added, removed or changed non-target ID once,
comparing name, grams, kcal and each macro exactly. Order and evaluator-only
reference annotations are not draft changes.

**Promotion is provisional:** require an actual documented local Ollama run,
all 20 valid pairs, no input issues, zero unrelated mutations, and median
post-correction calorie APE **≤25%**. Any failure means `not_qualified`
(at most beta), not a supported estimate-quality claim. The scorer exits `0`
for `provisional_pass`, `1` for `not_qualified` (including the synthetic
example), or `2` when it cannot read the manifest or observations JSON.
