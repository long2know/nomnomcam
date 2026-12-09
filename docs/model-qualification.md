# Local photo model qualification

This holdout checks the optional local photo estimate and single-item
correction flow. It is a release check for estimates, not a medical
accuracy claim. The manual diary does not depend on this check.

**W4 result: not qualified. Keep photo estimates optional and beta-only,
off by default.** Twenty meals were attempted; none yielded a complete
nutritional pair.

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

Verification reproduced the labels and selection for 20 depth-test dishes and
verified all 20 PNGs (8,113,348 bytes) without retaining files. `verify-sources`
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

Use the example shape for each structurally usable pair. Keep all draft rows,
including spurious ones, and their actual grams, kcal and macro grams. Use
`null` for an explicitly unknown weight or nutrient, not zero. Rows excluded
by the app are retained for the mutation check but do not count toward
nutrition or component matching. Use `offline`, `unresolved`, `malformed`,
`incomplete`, `unsupported`, or `quota` with a `reason` if the attempt failed;
include a schema-checked `before` or `after` with the verified photo hash if
available.

```sh
python3 -B tools/model-qualification/score.py \
  tools/model-qualification/synthetic-observations.json
```

`score.py` does not use the network. Its JSON lists each of the 20 expected
dishes with a status/reason and any valid stage metrics. Absent dishes or
required fields are incomplete; duplicate dish rows, hash mismatches and invalid
values are malformed. Unexpected rows or invalid run metadata are listed in
`input_issues`. The summary compares only the same complete, valid pairs and
is null per stage when there are none. `available_previews` separately reports
how many stages and nutrient totals were calculable, plus timings and mismatch
counts across all checked previews; these are not paired comparisons. Each
estimate sums included rows for that nutrient and is null if any included
value is unknown. Calorie APE is `100 × |estimate − reference| / reference`. The scorer reports
median and nearest-rank p90 (`ceil(0.9 × n)`), macro absolute errors per dish
and their mean in grams, and median/p90 elapsed milliseconds per phase.
Unrelated mutations count any added, removed or changed non-target ID once,
comparing name, inclusion, grams, kcal and each macro exactly. W4 evidence also
compares an ordinal for the full app row, so changes to other row metadata are
not lost during sanitization. Order and evaluator-only reference annotations
are not draft changes.

**Promotion is provisional:** require an actual documented local Ollama run,
all 20 valid pairs, no input issues, zero unrelated mutations, and median
post-correction calorie APE **≤25%**. Any failure means `not_qualified`
(at most beta), not a supported estimate-quality claim. The scorer exits `0`
for `provisional_pass`, `1` for `not_qualified` (including the synthetic
example), or `2` when it cannot read the manifest or observations JSON.

## W4 measurements

The [sanitized observations](../tools/model-qualification/w4-observations.json)
and [scorer report](../tools/model-qualification/w4-report.json) are from the
mounted merge `cd90227` (same tree as verified `01f2ab7`) with local
[`qwen3-vl:2b-instruct` Apache-2.0 weights](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct),
Q4_K_M, SHA-256 `afc393e3572c07db0bc84aa460d928a16c75f3fbb9ca9e0dccc4fbd2dafb573e`.
Ollama 0.40.19 ran on an AMD Ryzen 7 5800X with CPU affinity `0-3`, four
threads and one worker. Before scoring, a prompt-free preload used zero
VRAM and the worker had no GPU device handles; post-run VRAM was still zero.
An earlier setup unexpectedly used Vulkan and was stopped after 14 completed
case records. All measurements from that setup were discarded. The CPU run restarted
the entire fixed cohort on fresh app state, without changing the model,
prompts, selection, matching or correction rules, and did not retry any
case within the scored cohort.

| Route | Attempts | Checked previews | Wall median / p90 (all attempts) |
|---|---:|---:|---:|
| Analyze | 20 | 17 | 41.36 s / 49.75 s |
| One measured correction | 4 | 4 | 3.14 s / 4.66 s |

- **15 unresolved:** 12 missing targets, one ambiguous target, and two
  photo clarifications. **One malformed:** `502 ai_invalid_output`.
  No offline, unsupported, or quota responses.
- All 17 checked before previews and all four checked corrected previews
  contained unknown nutrition on included rows (110 before rows and 24
  after). The four correction pairs were therefore nutritionally incomplete.
  **No before or after calorie totals or macro totals were calculable.**
  Calorie APE median/p90 and macro absolute errors are unavailable, not zero.
- **Zero unrelated mutations across the four comparable corrections.**
  The disposable diary ended with zero saved drafts and zero confirmed
  meals. The checked before previews had 196 missing reference components and
  89 spurious rows; the four after previews had 74 and 13, respectively.
  These are different cohorts, not evidence that the corrections improved
  component detection.

This run establishes a coverage failure for W4, not a numerical accuracy
baseline. Limited catalog matching leaves unknown values, and the fixed
name matcher does not claim visual adjudication of ambiguous or unlisted
ingredients. Do not treat partial meal totals or unmatched labels as evidence
for promotion.

## Reproduce the mounted W4 run

The [W4 operator and proposal guide](inference-w4.md) and [PR #6 verification](https://github.com/long2know/nomnomcam/pull/6)
specify the pinned app and runtime. Build `cd90227` in disposable scratch with
locked dependencies, export with `BASE_URL=/nomnomcam`, and publish using
the production web bundle. Run the Kestrel publish on loopback with a fresh
identity key and database and a separate loopback Mailpit SMTP/API. Enable
only the local profile for the two mounted API routes. Leave the checked-in
defaults and other services unchanged.

Verify the [official Ollama 0.40.19 Linux x86-64 bundle](https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst) before running it
(SHA-256 `8eb99f9dd91c82f4c51a2c891415bfbdf07bd43f627d82514c47dfd613d2070f`).
Use fresh `HOME` and `OLLAMA_MODELS`, CPU affinity `0-3`, four threads, one
parallel job, one loaded model, a distinct loopback port and `OLLAMA_NO_CLOUD=1`.
Keep the verified archive's CPU libraries but move its `vulkan`, `cuda_v12`,
and `cuda_v13` directories out of the scratch `lib/ollama` loader path. CPU
affinity and CUDA device masking alone did not prevent Vulkan from using a
GPU. Explicitly pull `qwen3-vl:2b-instruct`, then preload it with a local
`POST /api/generate` containing the model tag and no prompt. Require the exact
digest and `size_vram: 0` in `/api/ps` before submitting any holdout photo.
In disposable scratch install `jsonschema==4.26.0` for the W4 runner only;
the offline scorer and unit tests need no packages.

Provide a local `ports.json` containing only the three isolated loopback port
numbers (`app`, `mailpit`, `ollama`). With the verified image cache and the
isolated services ready, run from the qualification checkout:

```sh
PYTHONPATH=.qualification-run-proof/python-libs python3 -B \
  tools/model-qualification/w4_eval.py \
  --ports .qualification-run-proof/local-cpu/ports.json \
  --photos ../nomnomcam-qualification-cache-proof \
  --out .qualification-run-proof/local-cpu/observations.json
python3 -B tools/model-qualification/score.py \
  .qualification-run-proof/local-cpu/observations.json
```

The runner checks the actual mounted OpenAPI SHA-256, model tag, fixture
hashes, and proposal/revision envelopes. It creates one empty draft per dish,
uses at least 21 seconds between serial analyze submissions on one synthetic
account, and never retries a holdout request. It matches names using normalized
exact names first and a fixed alias/preparation table second; it does not
inspect estimate quality to choose or replace a target. To send a correction
it applies just the exact photo proposal to bind the returned row IDs and
revision. It requests the prespecified grams for the unique included target
and scores only the returned preview, never confirms a meal, and checks that
the analyze and chat requests alone do not change the saved draft.

App row IDs, names, complete-row states and prediction text are not saved.
For comparing changes, the runner substitutes per-dish row, label and
state ordinals and retains measured numbers, public reference IDs and
allowlisted failure codes. Shut down only the disposable services and remove
their scratch and the image cache. Do not copy the inbox, database, payloads,
tokens, transcripts or cached weights into evidence.

### Single-call photo nutrition control

The opt-in `AuthorizedLoopbackAnalyzesOneAuthoredPlateWithoutWritingTheDraftOrMeal`
test runs the real authenticated Analyze route, image sanitizer, vision adapter,
validator, catalog, and signed preview. Its input is an original, unlabeled
drawing (egg on toast, peas, tomato halves), generated in memory. It never uses
a user photo, account credential, or hosted model:

```sh
NOMNOMCAM_TEST_PHOTO_NUTRITION_OLLAMA=1 dotnet test tests/NomNomCam.Api.Tests -c Release \
  --filter FullyQualifiedName~AuthorizedLoopbackAnalyzesOneAuthored --logger 'console;verbosity=detailed'
```

DevBox private relay `127.0.0.1:11434`, installed `qwen3.5:9b-q4_K_M`, tag
digest `56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90`
(Ollama `/api/tags`, Q4_K_M; `/api/ps` reported ~4.98 GB of model VRAM).
Final prompt: one `/api/chat`, 17.87 s, 4,096 context,
1,400 output-token limit, thinking off. All four included rows had estimated
nutrient origins; the saved synthetic draft was unchanged and there was no meal:

| Model row | Portion | kcal | Carbs g | Protein g | Fat g |
|---|---:|---:|---:|---:|---:|
| Toast | 30 g | 82.5 | 13 | 4.5 | 1.5 |
| Egg | 50 g | 75 | 0.5 | 6.5 | 5.5 |
| Green peas | 60 g | 40 | 9 | 2.5 | 0.75 |
| Tomato halves | 40 g | 17.5 | 2.5 | 1 | 0.4 |

This checks one complete accepted generation, **not nutritional accuracy**.
The items were recognizable, but no scale, food weights, tomato variety or
cooking fats were supplied. Earlier independent single-call controls took
19.84 and 30.88 s; one repeated peas and tomatoes. The final prompt asks not to
repeat sides and did not repeat them in this run. Check portions, preparation
and duplicate suggestions rather than treating a plausible result as measured.

A separate deterministic API regression replays the reported three-component
description with authored bounds. Against `62bb2ad` it failed at initial Analyze
with HTTP 502 `ai_invalid_output`; it now returns a rough mixed row, FDC 169768
potatoes and an unresolved sauce. The fixture verifies the subtotal, provenance,
and Apply/edit/Log boundaries; its nutrient numbers are not a model-quality result.

### Paired dish identification smoke

[Frozen cases, credits, licenses, source revisions, byte hashes and visual
anchors](../tools/model-qualification/photo-identification.v1.json). These are
two curated public photographs, not a held-out accuracy or nutrition benchmark.
Case A has two side bowls **on** the foreground plate. Case B has fries on a
different dish behind two sandwiches. The ambiguous meat or sauce type should
not become a fact just because the photographer named it. No photos are shipped.

**Decision: retain the production prompt.** The tested candidate gained a useful
dish name, but lost a source-backed rice match, repeated a side as background,
and still asserted an unverified type of meat. The other plate did not improve.
See the [four captured observations](../tools/model-qualification/photo-identification-observations.jsonl)
for all component names, preparations, placements, origins, amounts and coverage.

| Case / arm | Observed grouping and serving boundaries | Signed nutrition preview | Analyze |
|---|---|---|---:|
| A · baseline | “Fried pork cutlet”, rice, curry sauce and mixed salad as four groups. Cutlet **and** its breading counted. Both bowls included. Incorrectly asserted pork. | Five covered: rice `fdc-168878`, four rough rows. 1,424 kcal subtotal, 1,324–1,524. | 29.77 s |
| A · candidate | “Katsu curry set” correctly connects the cutlet, rice, sauce and salad. Sliced/coated preparation is more useful. No separate breading, but repeats the same salad as an excluded “Background salad bowl”. Still calls the cutlet pork while asking whether it is pork or chicken. | Four covered, all rough. “cooked and molded into a dome shape” no longer matches the known cooked-rice reference. 965 kcal, 875–1,055. | 24.82 s |
| B · baseline | “Burger with fries”; bun, patty, lettuce, tomato. Misses the second distinguishable sandwich. Fries recognized on the other plate and **excluded**. | Zero covered; all four included rows unresolved. No subtotal, not 0 kcal. | 15.99 s |
| B · candidate | Same groups and almost identical rows. Fries still correctly excluded despite the label; again misses the breaded sandwich and assumes the patty type. | Zero covered; same four missing, null subtotal. | 13.58 s |

These are not weighed portions. The different calorie sums do **not** show
which estimate was accurate. Each arm made exactly one generation for each
case; there were no retries of generated answers or hosted requests. Both
arms saw identical, uncropped, uncaptioned images. The Commons fetch was
rate-limited during setup, so the verified
public cache was used. B's trailing bytes were discovered before B reached
inference; the already-completed A result was not rerun.

DevBox `http://127.0.0.1:11434`, `qwen3.5:9b-q4_K_M`, pinned model digest
`56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90`.
Both used `photo-proposal.v1`, temperature 0, context 4096, predict 1400,
4 threads and thinking off. SHA-256 from the actual outbound request:

| Input | SHA-256 |
|---|---|
| A sanitized pixels encoded as JPEG (both arms) | `e1bba5af113c05eb2b2814ce33d21770765e765f8f56ee3cc5e65cbdf9afee3b` |
| B sanitized JPEG (both arms) | `f7722c1990bb0708589ccda5b24fef885c92cfbf19c05d2c3a042189a87de4fd` |
| Settings including schema (all four) | `d47d54429b2e5ab3972d67aae52211fdf4c1ee1d15a57e9260c23cd98f5f231b` |
| Baseline system + user text | `06f34429ebe7cb772a0735c55cb377d661afd746a1372cede8bd9d84e9155321` |
| Candidate system + user text | `e15f6073317a099e1264af99e1e40beaf8033db7ef6c8a3c99c090863e18dcb4` |

**Reproduce:** start both disposable checkouts at
`86d0afecad145409ae7ba67958c5d556faf9d524`, which packages the first study's
`3dfb234` baseline, `6c7e2ea` harness and archived patch. Leave the baseline
checkout unchanged. In the candidate checkout only, run
`git apply tools/model-qualification/photo-identification-candidate.patch`.
Do not apply the patch to the release branch. Restore with
`dotnet restore NomNomCam.slnx --locked-mode`. Run once in each:

```sh
# Set ARM=baseline or ARM=candidate to match the checkout; keep the two logs.
mkdir -p artifacts
NOMNOMCAM_TEST_PHOTO_ID_ARM="$ARM" dotnet test tests/NomNomCam.Api.Tests -c Release \
  --no-restore --filter FullyQualifiedName~PinnedPublicPlatesThroughAuthenticatedAnalyze \
  --logger 'console;verbosity=detailed' > "artifacts/$ARM.log"
```

By default the opt-in test downloads only the two pinned originals. To run
without contacting Wikimedia, set `NOMNOMCAM_PUBLIC_PHOTO_ID_CACHE` to a
directory containing those originals named `<sha256>.jpg`. A checksum or
length mismatch stops before inference. For B, extraction of the primary JPEG
preserves its decoded pixels and avoids sending the file's trailing data to
the app. Both arms use the real still-image validation and metadata removal.

Run `python3 tools/model-qualification/photo_id_pair.py BASELINE.log CANDIDATE.log`
to verify one call per case per arm, equal actual sanitized image and generation
settings hashes, and different prompt hashes. Inspect its row-level report
against the frozen anchors. Each success includes server coverage and a preview
reconstructed from its owner/revision-bound proof; neither Analyze nor this
read-only check applies or logs the synthetic draft.

### Second identification trial: prompt **and** generation format

**Decision: do not enable this challenger.** It restored the cooked-rice
reference and produced numbers on the sandwich photo, but counted food on
a neighboring plate and still asserted an unverified meat and duplicate
coating. There was no third trial. The first experiment and production
`photo-proposal.v1` behavior remain unchanged.

[Frozen protocol, case C license and gates](../tools/model-qualification/photo-identification.v2.json) ·
[Five observations with per-row raw field presence, rejection status, signed amounts and sources](../tools/model-qualification/photo-identification-observations.v2.jsonl).

The challenger inventories distinct assembled foods, separates tentative
dish labels from short food/preparation fields, routes uncertainty to a
question, and asks for bounds for recognizable foods. Its **outbound-only**
format requires `nutritionEstimate` after `portion`; an explicit object or
null is allowed. The matcher, public schema, independent v1 reader, proof,
portion math and log path were not changed. The true intervention therefore
was **not** a pure prompt comparison.

The first B trace did not record raw estimate presence. One new, same-setting
baseline diagnostic reproduced the unknown subtotal: all four included
components **omitted** the field (also omitted on the excluded fries), rather
than sending null or bounds that failed validation. Its matching signed rows
said `unavailable`. This explains the reproduced failure, not a reconstruction
of a missing original response. The original A/B results remain the primary
comparators. C was the independent, previously pinned Nutrition5k pilaf and
corn photograph; its pixels were inspected only after freezing the challenger.

| Case | Baseline → challenger, from actual signed previews |
|---|---|
| A · cutlet curry | Catalog white rice retained (`fdc-168878`, 150 g → 195 kcal in the challenger), and the duplicate *background* salad from the first challenger was absent. Still four disconnected dish labels, “Pork cutlet” plus separately counted “Breading”, and an added “Salad dressing” row guessed at **15 tbsp**. The cutlet's animal is not established by sight. Six included rows, 1,092.5 kcal, versus the original five / 1,424 kcal. **Fail.** |
| B · two sandwiches and rear fries | Original: one sandwich's ingredients, zero covered, fries excluded. Challenger: two distinct sandwich groups and all eight foreground ingredient rows got accepted rough bounds. But it called the right patty grilled chicken and **included the separate 150 g fries** (+375 estimated kcal); all nine rows counted, 1,560 kcal. More numbers did not mean a better serving boundary. **Fail.** |
| C · independent mixed-grain plate | Baseline: generic “Main dish”, mixed rice plus separate carrots/greens and corn; four rough rows / 570 kcal. Challenger: “Brown rice with mixed vegetables”, rice, mixed vegetables and corn; three covered rows / 492.5 kcal. No spurious plain-white-rice reference. The grain variety and sautéed/steamed preparation remain uncertain. A descriptive-label gain on one control, not an accuracy claim. |

Same local Qwen digest and 4,096 context / 1,400 output-token limit as above.
One `/api/chat` per observation; no hosted inference, draft mutation or meal.
B diagnostic 16.13 s, C baseline 14.66 s; challenger A/B/C 22.20/29.94/11.30 s.
Shared non-format generation settings SHA-256
`bccfc930248969a2bcb495fdfca76a57befe0bc3c0d33868f6192d7c10ca96ad`;
format `4e230dbacc1e284829eb2837cb618c9f4445d776ab61e6e7686bb20dbbd23053`
→ `f73b7ebf04bd6b47ce62c58fd1179d7aab33017bfcb0bbfeba331413633834ad`;
challenger prompt `8f97b44ccbfcba960ad012749e5f14d83a02f97c029387b94492e6a98a35b4af`.
C sanitized JPEG `4e8f56b3b1c9689afd36667521c97ab82c306c0a0781e9cfa2444d3d3efc7e14`;
A/B sanitized hashes match the first study.

The retained production path passed all 45 targeted locked Release tests
(including chicken/potatoes/sauce, source precedence, signed edits and the
synthetic hosted adapter). During the challenger suite one unrelated synthetic
one-second Retry-After timing assertion failed; all three isolated retry cases
then passed. No public image was resubmitted for this check.

**Reproduce on disposable checkouts only:** start both at the second study's
evidence commit `0d3fadef2467baa3b52bcac540608d20cb625b11`, not the combined
release or the first study's checkout. Use the same test and command above.
`NOMNOMCAM_TEST_PHOTO_ID_ARM=diagnostic` runs B and C on the unchanged
baseline. In the other checkout apply **only**
`tools/model-qualification/photo-identification-challenger-v2.patch`, then
`NOMNOMCAM_TEST_PHOTO_ID_ARM=challenger` runs A, B and C. C uses `<sha256>.png`
in the optional public cache. Compare the logs with
`python3 tools/model-qualification/photo_id_pair.py --challenger DIAGNOSTIC.log CHALLENGER.log`;
it verifies the frozen baseline bridge, identical images and non-format settings,
and distinct prompt/format hashes. No photographed dish names or source metadata
are sent as prompt text.

## Described-meal text controls

These are functional checks of two fictional messages, **not** evidence of
nutritional accuracy or recognition of an actual restaurant, branch or meal.
The first development control sent only the authored three-food narrative to
the default-local route. With the original 45s chat budget, 4,096-token
context and 1,000-token prediction ceiling, the API returned `504 ai_timeout`
at **44,968 ms** in inference. There was no final envelope or token count,
retry, fallback, saved change or hosted send. Afterward the selected tag was
not resident; another model was resident. This does **not** establish how
much of the timed-out request was queueing, cold load or generation.

The candidate uses Ollama 0.40.19 on loopback with the same installed
`qwen3.5:9b-q4_K_M`, digest
`56671c2ab9385f9cfcb404638e32cd62d88e3501d44822208363c010179a3c90`.
Before qualification, tags and show completed in 63 ms and 30 ms; show
reported 9.0B Q4_K_M and text completion. The candidate uses 2,048 context
tokens, four threads, thinking off, a short instruction and up to 640 output
tokens for an initial multi-food review (120s total); the independent
conversation control has 240 output tokens and the regular 45s total.

On `4e7a3ddd340d5f7a5ceb00afff4e264c64f9349e`, the two fixed turns each
made one `/api/chat` request:

| Authored control | Qualification (tags / show) | Generation / API result |
|---|---|---|
| Initial three foods | 68 / 25 ms | No final envelope in 119,743 ms; JSON `504 ai_timeout` at 120,180 ms. No token counts available. |
| Independent dish/place correction | 38 / 20 ms | Signed `200 proposal` at 17,573 ms. Load 16.259 s; 396 prompt tokens in 0.332 s; 27 generated in 0.786 s. |

The paired test **failed**, not passed: this candidate's initial extraction was not live-qualified.
The second turn returned a proposal, but the paired assertions stopped at
the first failure. The target was again nonresident after the controls, with
another model resident. That observation does not identify a scheduler or
schema defect. Do not evict other workloads, increase global timeouts, or
switch to a hosted model. Fake-provider/API results do not replace a live check.

Reproduce only on an authorized local test instance. The opt-in test creates
fictional accounts/drafts on loopback Kestrel. It sends exactly one fixed
description of a mushroom burger, waffle fries and herb dip, then one fixed
house-curry dish/restaurant/town correction against an independently saved
synthetic draft. It checks row count, four-nutrient ranges, place fields,
unchanged unrelated rows, signatures and no writes. The relay records only
operation timing and model counters, never a transcript or credentials.

```sh
NOMNOMCAM_TEST_LOOPBACK_DIALOGUE=1 dotnet test tests/NomNomCam.Api.Tests \
  --no-restore --filter FullyQualifiedName~MealChatPrivateLoopbackProducesFictionalInitialAndContextReviewsWithOneCallEach
```

### Compact initial evidence — one new predeclared control

`1cb7a56dbcdd4484c9a546841aa51a7a8015fb66` replaced the initial outbound
grammar (1,554 minified bytes) with **279 bytes**, four required fields, no
optional nested objects or numeric arrays, and a 480-token prediction ceiling.
The server still expands and validates literal foods, portions, references
and four lower/upper nutrient bounds before signing. Public wire, model,
input projection, 120s initial deadline, no-retry policy and conversation
mode are unchanged.

A separate, predeclared fictional Kestrel control named a **bean burrito,
tortilla chips and one tablespoon of ranch dressing at Cedar Kitchen in Kent**.
One request, no retry: tags 75 ms; show 31 ms; `/api/chat` 32,754 ms; API
`200 proposal` in **33,363 ms**. Ollama reported 27.453 s load, 298 prompt
tokens in 0.351 s and 140 generated tokens in 4.944 s. The signed preview
had the three editable named foods and both stated place fields, two
hypothetical four-nutrient ranges (diary amounts/nutrients still unknown),
and one compatible USDA ranch tablespoon. No restaurant listing was claimed.
The original draft was unchanged and the diary remained empty.

**Passed**, without changing the model or the fixture text after sending.
This proves the compact path can work on that instance. Different startup and
scheduling conditions preclude attributing the entire latency difference to
the grammar; this is not a benchmark of accuracy, speed, or timeouts.

```sh
NOMNOMCAM_TEST_LOOPBACK_DIALOGUE=1 dotnet test tests/NomNomCam.Api.Tests \
  --no-restore --filter FullyQualifiedName~MealChatCompactRowsQualifyOneVariedFictionalInitialOnLoopback
```

### One place and one portion

The earlier 17.573 s context-only proposal is not evidence for a combined
place-and-portion correction. On `2158eedf5a22e743299ff6cb5b788c5bf91213da`
the first additional fictional control asked to move the meal to Renton and
halve the 160 g fries. Tags/show took 51/21 ms; no final envelope arrived
from `/api/chat` in 44,776 ms. The route returned `504 ai_timeout`; no
retry, fallback or mutation. That control **did not pass**.

On `6c73db1526201483e59fbc35fed6fdba02f340ee`, a separable positive
portion clause naming one row can use a 272-byte output grammar and
120-token prediction cap. Stored metadata, coordinates and row IDs are not
sent. This is still one selected-model generation, not a local inference
substitute; arbitrary conversations and the 45s conversation deadline are
unchanged. The next predeclared control instead says the place was Auburn
and half the known 120 g onion rings was eaten.

**Live limitation:** tags/show took 48/23 ms. The compact `/api/chat` call
returned no final envelope in 44,750 ms; inference timed out at 44,907 ms,
and Kestrel returned `504 ai_timeout`. No token counts are available, and
there was no retry or fallback. Known-row, genuinely unknown-row, source
preservation, and signed assumption-adoption cases pass with the bounded
provider/SDK fixtures. They do not prove this live compound turn completed.
To distinguish waiting for a shared worker from model execution, reserve a
quiet private test slot for the exact tag before any further qualification;
do not increase the ordinary chat deadline or evict another workload.

```sh
NOMNOMCAM_TEST_LOOPBACK_DIALOGUE=1 dotnet test tests/NomNomCam.Api.Tests \
  --no-restore --filter FullyQualifiedName~MealChatCompactContextQualifiesOneVariedKnownRowOnLoopback
```
