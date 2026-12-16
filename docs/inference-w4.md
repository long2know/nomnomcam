# Optional photo and edit proposals

The private diary works without AI, including readiness, manual editing and
confirmation. The [1B browser beta](photo-edit-w5.md) uses these authenticated
API routes. This is not an accuracy claim. Ollama must be an
operator-controlled local service. No route automatically downloads a model,
switches providers or keeps a conversation history.

## Optional Azure OpenAI meal photos and text chat

The signed-in `GET /api/v1/inference/azure-chat` reports only the notebook's
local configuration status and, when ready, one deployment. It does not probe
Azure. With approval for this send, use `X-NomNomCam-Inference-Provider: azure-openai`
and `X-NomNomCam-Inference-Model: <exact deployment>` on draft `analyze`, `review-comparison`,
`meal-chat` or `chat`. The photo routes require an image-capable deployment and send one
sanitized JPEG; an advisory also sends only the verified candidate differences. Text chat
does not send an image. Omit Copilot source, reasoning effort and local model headers. Other
operations reject that provider. A generated reply reports `hosted.source` as
`azure-openai` and `hosted.model` as the deployment; a notebook-only answer
has no hosted provenance. See [operator setup, billing and transport](operations.md#azure-openai-for-meal-photos-and-chat).

## Optional GitHub Copilot

The operator can provide [Notebook Copilot, My Copilot, or both](github-copilot-connection.md).
Only My Copilot needs the operator's GitHub App OAuth client ID and the
user's device approval in **Account**. Hosted inference is
independent of local inference: keep `NomNomCam__AI__CloudAllowed=false`;
that setting prevents Ollama's external model paths.

The signed-in `GET /api/v1/account/copilot/models` takes only
`X-NomNomCam-Copilot-Source: notebook|personal` and returns a `source` and `models` array
of up to 100 eligible conversation models. Each model has `id`, `name`,
`supportsVision`, `supportsCompletion`, and `reasoningEfforts`.
Selection uses the case-sensitive `id`; input support and reasoning efforts
come from the official SDK for this account's selected source, not hardcoded model names.
Requirements, entitlement and catalog entries can change. Before opening
a session, NomNomCam uses the SDK to resolve managed policy without running
a policy helper. It declines policies requiring capabilities beyond
read-only inference, such as managed hooks, plugins or MCP servers.
The session enforces supported managed model rules. If policy cannot be
verified or conflicts with the selected model or effort, NomNomCam fails
without sending the prompt or choosing another model.

Send these headers on the individual action to use GitHub Copilot:

| Header | Value |
|---|---|
| `X-NomNomCam-Inference-Provider` | `github-copilot` |
| `X-NomNomCam-Copilot-Source` | `personal` (My Copilot; legacy hosted default) or `notebook` |
| `X-NomNomCam-Inference-Model` | One exact `id` from that source's live catalog |
| `X-NomNomCam-Reasoning-Effort` | Optional: one reported value from `low`, `medium`, `high`, `xhigh`, or `max` |

Omit **all** hosted headers to use the configured local routes. Selection is
supported on availability, draft analyze, comparison review and chat, menu photo, recipe photo
recipe text and food-alias suggestions. Use a JPEG-capable model for any photo; a text-only model
can handle chat or pasted recipe text. The same selection headers on
availability qualify the selected model and effort and distinguish text from
photo support. The editor offers the working or applied photo estimate’s
verified model as a meal-scoped Chat default, unless the user explicitly
chooses another. This is not authorization for a Chat send. A second opinion is
a second explicit analyze request that counts toward the same quota; neither
proposal replaces or applies the other. On generated photo/chat/reviewer results,
`hosted` records the source, exact model and optional reasoning effort.
Retry only that same selection; changing the payer or model is a new consent.
An existing signed draft proposal is evidence for its owner's document, not
billing authority. A reviewer or correction may use a different *explicitly
authorized* source, never the source of a proposal token by implication.

Each explicit cloud request sends only what that action needs: the
re-encoded JPEG, pasted recipe, or current chat message. For chat, disclose
the scoped target details for precise edits, or up to six candidate food
labels for natural interpretation, **before that turn**. A chat never sends
the photo, full diary, notes or an earlier transcript. Photos and text go to GitHub Copilot under the selected
connection's billing and data-handling policies. The
SDK runs in-process, with no tools or persisted session history. NomNomCam
validates one JSON reply against the same versioned schema and review guards
as Ollama. A selected provider or model failure never falls back, retries
an invalid proposal, or changes the draft. The SDK's transport remains
bounded by the request deadline.

| Status | Example problem codes |
|---|---|
| `400` | `invalid_inference_selection` for missing, repeated or malformed selections |
| `402` | `copilot_quota`: Copilot reported a usage or credit limit, not the notebook’s per-minute limit |
| `403` | `copilot_access_denied`: Copilot denied access; listing a model does not grant generation permission |
| `409` | `copilot_not_connected` (notebook connection), `copilot_authentication_failed` (provider authentication), or a draft revision conflict |
| `422` | `copilot_model_unavailable`, `copilot_selection_conflict` (exact model/effort not confirmed), `copilot_vision_required`, `copilot_reasoning_effort_unsupported`, `copilot_image_limit` |
| `429` | `ai_quota` (notebook) or `copilot_rate_limited` (provider) |
| `502` | `ai_invalid_output` |
| `503` | `copilot_unavailable`, `copilot_policy_unverified` (read-only operation not established), or `ai_busy` |
| `504` | `ai_timeout` |

## Editor contract

In **Add Meal → Menu photo or text**, choose a photo of one
readable printed dish, check the preview, and explicitly select **Read menu
photo** to send it. The authenticated `POST /api/v1/inference/menu-photo`
accepts just an `image` part with the same photo limits as plate analysis and
uses the configured local vision profile or the explicitly selected Copilot
vision model, with the same photo quota. It returns reviewed
menu text (`menu-extraction.v1`) and up to six matching catalog references;
`item: null` asks the client to suggest a tighter crop. Matches are not the
restaurant's recipe, nutrition or portion. No draft or diary write happens.
Photos and extracted text are not saved; the preview and results only stay
in the tab until cleared or closed. You can also type or paste a dish name:
that search only offers exact catalog names. For an unmatched description,
shorten or change the search, or enter known nutrition manually. To add
either kind of result, select the reference, set the amount you ate, and
choose **Use menu reference in draft**.

All paths below are under `/api/v1` on the configured mount. Start with the
current **saved** draft and its `revision`. All read-only draft POSTs
require the session, same `Origin` and `X-CSRF-Token`.

| Route | Request |
|---|---|
| `GET /inference/availability` | `{ analyzePhoto, proposeEdit }`, each `{ available, code, guidance, localModel? }`. Only a ready local route includes its qualified model tag. Check on demand, not with every diary load. |
| `POST /drafts/{draftId}/analyze` | `multipart/form-data`: exactly one `baseRevision` decimal integer field and one file part named `image`. Let the browser set the boundary. Still JPEG/PNG/WebP only, 10 MiB and 24 megapixels maximum. |
| `POST /drafts/{draftId}/review-comparison` | Same `baseRevision` and `image`, plus `candidateA` and `candidateB` as signed proposal JSON text fields. [Review contract and limits](#comparing-two-photo-proposals). |
| `POST /drafts/{draftId}/chat` | JSON `{ baseRevision, message, context?, sourceProposal? }`. Message ≤600 characters; body ≤8 KiB without a source proposal and ≤256 KiB with one. See below. |
| `POST /drafts/{draftId}/meal-chat` | JSON `{ mode: "initial" \| "conversation", baseRevision, message, sourceProposal? }`. Same chat/body limits. Returns `meal-intake.v1` or `edit-proposal.v1`. |
| `POST /drafts/{draftId}/nutrition-review` | JSON `{ baseRevision, sourceProposal?, choices? }`, ≤256 KiB. Private, read-only calculation using the bundled food references; no model, photo, outside service or conversation history. |

These are **still-only REST contracts**. The [web picker](photo-edit-w5.md#which-still-is-selected)
can prepare a single still locally from supported phone/animation formats. Raw
clients must do their own selection: appending a movie to a JPEG, or uploading
an animated PNG/WebP directly, still returns `422 invalid_image`.

For local Analyze, comparison review, `/chat` or `/meal-chat`,
`X-NomNomCam-Expected-Local-Model` can require the exact qualified tag.
An inherited photo model must match the configured `proposeEdit` profile
to continue in Chat. This **precondition**
cannot route a request or select another profile. A mismatch returns `412
local_model_changed` before any generation. Never combine it with hosted
selection headers.

**Describe a meal.** `initial` requires *both* the saved draft and any signed
working preview to have no food rows. One call to the chosen text Chat model
can propose up to eight named foods, separating sides from the entrée, plus
stated dish, restaurant and locality. A name or town is not a verified branch.
An unstated amount remains unknown in the primary preview (`1 unspecified`
in the editor), never a listed serving. A recognizable food can have checked low/high bounds in
`[kcal, carbohydrate g, protein g, fat g]` order. Without a stated portion,
these bounds are conditional on the displayed hypothetical portion. If the
server also returns `suggestedPortions`, it is a separate signed preview of
the same rows using named portion assumptions. Choosing it or restoring the
primary pair is local: no second generation, save or log. Only the chosen
exact document/token is continued or applied. Signed text estimates carry
`source: "chat_model"` on their basis and projected range, not manual values
or an official menu identity. Estimates on a stated amount need no assumed portion.
After refining the chosen preview, do not restore an initial pair over those edits.
Only a compatible reference and supported stated portion supply catalog values.
The [private generator format](../contracts/schemas/described-food-rows.v1.schema.json)
has four required fields: food-row strings, dish, restaurant and locality.
It is **not** the signed response. The server independently checks row
structure, count, literal user evidence, quantities, reference compatibility
and nutrient bounds before constructing the public preview.

Use `conversation` with the latest exact document/token (or the saved draft)
for free-text follow-ups. A change to the dish, restaurant or town preserves the
food rows unless the same turn independently grounds one explicit portion
correction. For “the Renton location, and half the fries,” a verified 160 g
fries row becomes 80 g in the same signed place preview. With an unknown
amount, `portionReview.status: needsPortion` keeps the supported place change,
leaves the row untouched, and asks about that row. Continue from that signed
pair. Contradictions or multiple target rows do not authorize a partial
rewrite. A separable context/known-row clause can use a [small private
format](../contracts/schemas/context-portion.v1.schema.json) on the same
chosen model; other wording uses the general interpreter. Both paths check
the original words and the signed basis before a review is issued. Changing
restaurant/locality clears a stale selected place. Row corrections and
questions retain their `edit-proposal.v1` review/answer behavior. `/meal-chat`
sends only the current message and necessary bounded food labels with ephemeral
handles, not a photograph, saved metadata, transcript, IDs, address or point.
It uses the text profile by default; hosted sends require the explicit payer
source and exact selected model/effort after consent. No external lookup,
second classification, retry or automatic Apply/Log. The proof on a text
revision cannot be used as evidence in a same-photo comparison.
The direct “Recalculate nutrition.” shortcut still reads the verified
working totals without a model generation or hosted attribution.
The total initial request budget is 120s for cold startup and multi-row
extraction; conversation and legacy row chat stay at 45s. The route's input
read deadline remains 8s. The proxy example allows the API to return its own
timeout problem; it does not restart a generation.

Omit `context` (or `context.intent`) for Auto. The server recognizes narrow,
single-row requests such as `Set rice to half a cup`, `I only ate 120 g of
the rice`, or `Exclude the chutney`. To correct a food, try `The Thai basil
leaves are actually cilantro` or `Replace rice with tofu`. It matches a
whole row name or a unique known short name, not a model's guess. With
`context.selectedItemId`, `Replace this item with tofu` targets the selection
and a reply such as `Actually, make that 100 g` can update the selected row.
For other meal language, Auto makes **one text generation**, not a classifier
followed by a second editor. For example, `The white sipping sauce is ranch.`
and `I meant ranch when I said white dipping sauce` can replace the same
uniquely grounded row. `Is the white sauce ranch?` asks about its label; it
does not identify the sauce or change the meal. `Why are the sauce macros
unknown?` and `Do I count the sauce if I didn’t eat it?` can be answered from
the current draft or signed working preview. If a row has no recorded nutrients,
a nutrition question can also return a **generic reference estimate** using
the same preferred food, preparation and portion math as nutrition review.
The answer uses the row's listed amount, or a single amount explicitly tied
to that food in the question (“2 tbsp of ranch”). If the amount isn't supported,
it explicitly compares one documented reference serving (or 100 g). That serving is not
assumed eaten, official restaurant data, or added to the draft or its totals.
An ambiguous match still needs review. Partial entered values are not filled
with a generic estimate. For a recorded food, both a direct `rowNutrition`
answer and a fact appended to an explanation use the current portion’s
projected values and available low–high bounds. The answer distinguishes
photo or Chat estimates, manual overrides and catalog references, notes an
estimated portion separately, and identifies excluded foods.

On explicit photo analysis, placement and appearance can support a **tentative**
identity for a distinct food: for example, a smooth spread on a burger might
be mayonnaise or aioli; a speckled dip beside fries might be ranch. The
photo review keeps `Likely …` in the editable row name, the cues and serving
assumptions in the review notes, and any rough nutrient range marked as an
estimate. A plain pale dip need not be either food. The image does not
establish a recipe, allergen safety, or what was eaten. Nutrition review
can offer a reference for the suggested identity but won't link it without
a choice. Text chat can discuss that signed label and compare a serving
conditionally; it does not inspect the photo or invent visual evidence.

Both providers use the internal [`meal-dialogue.v1`](../contracts/schemas/meal-dialogue.v1.schema.json)
contract. The input is `{message,rows:[{handle,label}]}` only. Labels are
bounded to 120 characters, narrowed by the message or selection; `r1`–`r6`
are local to that request. Too many candidates require a more specific row;
they are not silently truncated. Meal-wide questions need no row labels.
The model can explain a food comparison or identification clue in its own
words, select a stored fact or follow-up, or suggest one replacement or
measured portion with quoted evidence. The server binds a handle back to the
authenticated working rows and checks the user's actual words, units and
scope before building a preview. An echoed label is not sufficient evidence.
When an affirmative subject uniquely names a working row and its predicate
explicitly names a recognized food, both transports narrow that turn’s
schema to the exact quoted subject, replacement and handle, or a clarification.
The model cannot narrate the change instead, swap the old and new names, or
trigger a second generation. Other word orders still use the full dialogue
model; a question or hypothetical is never treated as that assertion.
Questions, alternatives and hypothetical amounts never authorize an edit.
For example, `Why might ranch make these dumplings more caloric than soy
sauce?` can return a short model-written qualitative explanation. This is a
separate read-only schema variant: `{"kind":"explain","explanation":"…"}`.
The quoted prose is display text, not an instruction or a recipe observed in
a photo. Reject unsupported quantities, links/markup, tool-like requests,
clinical advice and claims to have inspected the meal. Only the server can
append a requested `fact` (`rowNutrition`, `rowPortion` or `mealNutrition`);
row facts need a grounded handle and user evidence. No model-supplied value
updates nutrition. For calculation or reference choices use nutrition
review, not another photo analysis. A failed validation does not make
another generation.

Explicit controls still accept `{ intent?, selectedItemId?, portion? }`. Use a
row ID with `setPortion`, `replaceFood`, `include`, `exclude`, or
`removeItem`; `addItem` takes no item ID. With an intent but no ID, the server
can bind a single unambiguous name. Adding a food still requires explicit
intent. A replacement keeps the row's portion, inclusion and group and uses
only preparation stated in the message.
Replacing a food drops its old photo nutrition and uses a compatible catalog
match if available. A rough estimate is not a manual pin. Replace a food with
pinned manual nutrition in the manual editor.

`It was two serving spoons of rice, not a cup.` asks `need_portion` for the
rice row. The trailing contrast does not supply a unit. Show `itemId`, the
editable `suggestedPortion` (the row's current portion, not a conversion),
and the supported `units`, or keep editing manually. While the row is current,
the composer shows **Adjusting** and its name. A complete amount reply like
`Actually, half a cup` or `It was half a cup` carries that row's `selectedItemId`
and the original wording. A named food, alternatives, ambiguous clarification
or a new revision do not inherit the old target. For `setPortion` or
`addItem`, submit a quantity and supported unit in text or send the exact user
choice in `context.portion`. For example, after the user chooses 0.5 cups
cooked for the rice:

```json
{
  "baseRevision": 7,
  "message": "0.5",
  "context": {
    "intent": "setPortion",
    "selectedItemId": "f716c1fb-04c6-40ea-bd74-add493e35b1b",
    "portion": { "quantity": 0.5, "unit": "cup_cooked" }
  }
}
```

To correct an unapplied photo, chat or nutrition preview, send its exact `{ document,
proposalToken }` as `sourceProposal`. For a selected row, use the ID from
that response's `preview`, not its authored `document`. The server verifies
the signed document, account, draft, base revision, and expiry before
reconstructing the rows and nutrition. Do not send the preview, photo,
prior messages, or browser edits as a source. Send the latest working proposal
on each turn; the server does not store a conversation or invalidate other
unexpired proposals on the same saved revision. A clarification leaves the
working proposal intact. Setting a portion never changes inclusion or another
row. An `include` that would double-count a whole dish asks for clarification
rather than excluding another row.

Analyze and chat return `{ schemaVersion, baseRevision, decision, proposal, preview,
document, proposalToken, question }`. The version is `photo-proposal.v1` or
`edit-proposal.v1`. On `clarification`, only `question` is non-null among the
result fields. Chat can also return `decision:"answer"`: `answer` is
`{message,itemId}` (`itemId` may be null), and `question`, `proposal`,
`preview`, `document`, and `proposalToken` are null. Display the answer as
read-only and retain the working preview; `answer` is absent on older
variants. On `proposal`:

- Show photo `proposal.groups[].components`, `assumptions`, `questions`,
  estimated ranges and background separately. Photo proposals **append** rows;
  they never change prior items. Background and alternative wholes do not
  contribute to totals. In `preview`, appended IDs appear in group/component
  order. Chat and exact apply retain those IDs; items not yet in the saved
  draft have a null or omitted `id` in `document`.
- Use `preview` for nutrition and origins, not the raw model output. In the **same**
  Analyze generation, the selected local or hosted model can supply `nutritionEstimate`
  with `low` and `high` arrays: `[kcal, carbohydrate g, protein g, fat g]` for
  the entire proposed portion. One mixed row refers to the whole mixture, not
  its main ingredient alone. Old proposals can omit the field. Malformed bounds
  discard only that estimate. The response's optional `nutritionEstimateIssues`
  identifies affected preview rows by `itemId` and `status` (`"invalid"` or
  `"unavailable"`); the model cannot write these notices. In both cases an independently
  compatible catalog match still wins. The server rejects model meal totals.
- Compatible sources win over model numbers. Plain cooked mashed potatoes use
  the generic USDA SR Legacy **Potatoes, mashed, ready-to-eat** (FDC 169768):
  120 g gives 127.2 kcal, 15.96 g carbohydrate, 2.364 g protein and 6.012 g fat.
  It is a representative food, **not** evidence of butter, oil, milk, a brand or
  a restaurant recipe. The listed cup weighs 229 g; do not infer other densities.
  Dry flakes, fried or named restaurant dishes are not this generic match.
  Plain cooked white rice can match the
  bundled cooked rice entry even with a note about the white-rice variety.
  Brown, fried, raw, or mixed rice and rice with added fats are not treated
  as plain white rice. If a matched plate food has a cooked-cup serving but
  no plain-cup serving, a photo estimate in cups can use the cooked cup
  without changing the amount or estimated range. Show `estimated` name,
  portion, inclusion or grouping separately from manual choices. Free-text
  assumptions and questions are for review and aren't copied into storage.
- Without a compatible reference, the server uses the midpoint of valid bounds
  in `items[].nutrition` and reports `estimated` (not pinned) for each affected
  nutrient. `items[].nutritionEstimate.low/high` are in the same milli-units
  as `nutrition`. A manual nutrient, including zero, takes precedence over that
  estimated field. Ordinary edits can resize the same saved food and preparation
  from its original basis in the same unit, or among US volume measures (one
  cup = 16 tbsp = 48 tsp). No gram/volume or count conversion is invented.
  Changing identity or selecting an incompatible unit discards the old basis.
  Only exact signed proposals can introduce a basis; unsigned inputs cannot.
- `nutritionCoverage` returns `subtotal`, `low`, `high`, `coveredCount` and
  `missingNames`. It includes only **complete, included** rows. Exact fields
  contribute their point value at the shown quantity to both bounds (not a
  second estimate from the optional portion-size range); no contributing rows means
  null, not zero. Bounds are a rough envelope, not a statistical confidence
  interval or measured portion. `totals` still propagates missing nutrients.
  You can explicitly log incomplete included rows. A confirmed snapshot
  retains them, their known fields, estimated origins and ranges. On incomplete
  documents `knownSubtotal` includes known fields even from partly known rows.
- To accept the proposal **as shown**, PATCH the existing W2 draft with
  `{ expectedRevision: baseRevision, document, proposalToken }`. The token
  binds that exact document to the account, draft and revision, is valid for
  15 minutes on the issuing process, and contains no photo or transcript. For
  edited suggestions, use an ordinary PATCH with no token. In either case
  use the returned draft (and its IDs) for further edits. Then, separately, the
  user may confirm with the current revision and an idempotency key.

A stale request or late reply receives `409 draft_revision_conflict`; reload
the draft. An expired or mismatched source receives `422 invalid_proposal_token`;
discard that working proposal rather than silently editing the saved draft.
No inference POST updates a draft or extends its expiry. Unsupported uploads
receive `415 unsupported_image` plus conversion guidance; oversized uploads
receive `413 request_too_large`. Handle `408 ai_input_timeout`, `429 ai_quota`,
`503 ai_busy`/configuration/offline states, `502 ai_invalid_output` and
`504 ai_timeout` by keeping the manual editor intact. Use plain text for all
answers and candidate names.

### Reviewing sourced nutrition without inference

The nutrition review returns `preview`, per-row `resolutions`, `knownSubtotal` and `unresolvedCount`.
`knownSubtotal` adds each available nutrient of **included** rows; a field with no data stays null.
If none is known the subtotal itself is null. A positive unresolved count means the subtotal is
**not** the whole meal total. Excluded foods never count. Label values, including an entered zero,
are not replaced. Logging is a separate choice and does not require resolving every food.

The server offers references from the [bundled SR ingredients](recipe-intake.md#bundled-usda-data)
and [prepared foods](fndds-catalog.md), not a brand, restaurant or inferred recipe. A candidate
contains the source, version, per-100 g values and documented serving weights in `food`.
`standardPortion` and `standardNutrition` illustrate one serving (or 100 g), **not** the amount eaten.
For example, ranch proposes generic regular dressing, with fat-free and reduced-fat alternatives.
Regular ranch is 430 kcal, 5.9 g carbohydrate, 1.32 g protein and 44.5 g fat per 100 g.
Its listed tablespoon weighs 15 g and supplies 64.5 kcal: **2 tbsp = 129 kcal**,
1.77 g carbohydrate, 0.396 g protein and 13.35 g fat. An unidentified white sauce is not
automatically ranch, and one unmeasured “portion” is not a tablespoon.

A `replaceFood` preview with a strong match but no compatible amount can include
`portionSuggestion`, the same row resolution returned by nutrition review. The
replacement itself leaves the amount alone. When `canEstimatePortion` is true,
the user may choose the preferred reference's documented serving by sending
`{itemId, foodId, foodVersion, useEstimatedPortion: true}` **instead of** a
measured `portion`, with the current signed source. The server checks the
match and eligibility again and derives the serving from the catalog. The
new signed preview marks the portion estimated, not pinned; nutrient values
come from the reference. An arbitrary 100 g comparison, a compatible portion,
a pinned field, an excluded row or an uncertain identity cannot authorize
this choice. Declining it keeps the previous preview without a request.

With no `choices`, a strong reference with a compatible amount can be proposed for each included
unknown. To refine a review, send only the desired rows as
`choices: [{itemId, foodId, foodVersion, portion?: {quantity, unit}}]`, using the item ID in the
current preview and that candidate’s units. Choices do not change unrelated rows. A change returns
a new signed `document` and `proposalToken`; pass that exact pair as `sourceProposal` on the next
review or chat, regardless of provider. A null pair means the basis did not change: keep the current
one. Nothing is written until an explicit PATCH; logging remains separate.

## Operator setup

### Published image: quickest opt-in

The base `compose.production.yaml` starts the published app in manual-only
mode. Reuse an approved installed DevBox model via the
[private bridge overlay](operations.md#existing-devbox-daemon-on-a-named-private-bridge)
if available: use the actual daemon's Docker alias `desktop-ollama`, not the
desktop's host loopback relay. Otherwise use the
[dedicated pinned Ollama overlay](operations.md#dedicated-pinned-ollama).
Both overlays select `qwen3.5:latest` when `NOMNOMCAM_OLLAMA_MODEL` is unset
or empty; set it to another exact installed tag to override. A model digest
pin is optional. Set `NOMNOMCAM_LOCAL_AI_ENABLED=true` with that overlay after
the disposable smoke. No app rebuild, automatic model download or cloud service
is involved. Follow the [production runbook](operations.md#optional-local-inference)
for the enabled startup command and
[bounded photo proxy settings](operations.md#tls-proxy-and-startup).

### Local profile settings

`NomNomCam__AI__Enabled` and `NomNomCam__AI__CloudAllowed` default to `false`.
Leave cloud disabled. Each enabled route must be assigned a profile:

```text
NomNomCam__AI__Enabled=true
NomNomCam__AI__CloudAllowed=false
NomNomCam__AI__Routes__AnalyzePhoto=local
NomNomCam__AI__Routes__ProposeEdit=local
NomNomCam__AI__Profiles__local__Driver=Ollama
NomNomCam__AI__Profiles__local__Endpoint=http://ollama:11434
NomNomCam__AI__Profiles__local__Model=qwen3.5:latest
NomNomCam__AI__Profiles__local__Threads=4
```

For an existing private Ollama server, use its reachable private endpoint
and copy its installed tag from `ollama list`, preserving case.
The endpoint is an HTTP origin with no path, credentials or query, using a
loopback/private literal address or single-label private DNS name. Resolution
and connections must stay private; proxies and redirects are disabled.
Ollama must run with `OLLAMA_NO_CLOUD=1`, without debug/payload logging.
Tags must be explicit and locally installed. The sole `:latest` exception is
the literal `qwen3.5:latest`; bare `qwen3.5` is not a substitute. `/api/tags`
requires one exact local match; `/api/show` independently checks locality,
chat completion and, for photo analysis, vision.

Leave `NomNomCam__AI__Profiles__local__Digest` unset or empty to use the tag
alone. In that mode the default alias follows only the operator's local
updates; NomNomCam never pulls it or falls back to another tag. To require a
particular installed revision, set the digest to the full
`sha256:<64 hex digits>`. A malformed configured pin returns `ai_misconfigured`;
a missing, invalid or different installed digest with a pin returns
`ai_model_digest_mismatch`. Missing tags, remote models and missing capabilities
have their own status codes. Apart from a qualified tag, the client does not
receive profile names, endpoints, digest pins or other configuration
details. Review tag or pin changes before restarting; an unqualified route
stays unavailable.

The [historical W4 CPU measurements](model-qualification.md#w4-measurements)
used [`qwen3-vl:2b-instruct`](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct),
not `qwen3.5:latest`. Those Apache-2.0 weights are distinct from
`qwen3-vl:2b`, the thinking variant that did not return complete JSON within
the output budget in the smoke.
`Threads` sets the Ollama CPU worker count (1–16, default 4). Match it to
the cores assigned to the Ollama process; auto-detection can oversubscribe a
CPU-affinity-restricted runner.

Inference is capped at two host jobs plus two waiting, at most one outstanding
job per account, with eight suggestion requests (at most three photos) and
twelve availability requests per account per minute. Notebook-funded actions
also share a 30-action-per-minute app budget, including catalog checks. Queue wait is at most
two seconds; sending a photo is capped at 20 seconds. Total budgets are 120
seconds for photo, 45 for chat. Three transient provider failures open a
profile's breaker for 30 seconds; the next request can probe it. A generation
rejected by Ollama with `429` or `503` can retry once with the same model,
private endpoint, and request deadline. The adapter waits 100 ms when
`Retry-After` is absent, honors valid hints up to two seconds, and does not
retry memory allocation failures, timeouts, resets, or invalid results.
Chat and the optional [comparison reviewer](#comparing-two-photo-proposals) are never retried.
Photos are decoded only after size/header checks, oriented and rendered to a
fresh JPEG (longest edge ≤1600), and never stored. The app records operational
codes and timings, not photo data, text, OTPs, raw models' responses or endpoint
URLs.

Photo analysis sends the same published JSON Schema in both `format` and the
system prompt, as [Ollama recommends](https://docs.ollama.com/capabilities/structured-outputs).
The prompt gives compatible local servers that do not enforce `format` a
chance to return a usable proposal. A tentative dish label groups visible
foods; it is not evidence for a recipe. Only visible food and drink should
be proposed as components. Non-food objects are ignored, background food
is excluded, and uncertain ingredients are described broadly. Possible
hidden ingredients belong in assumptions or questions, not in rows. The
prompt asks for rough portions and, when scale cues support them, ranges
in the same unit. The model does not estimate calories or macros; only
the app calculates nutrition from known foods or user-entered values.
The response still has to pass the same envelope, schema, and semantic
checks; the app neither extracts JSON from prose or reasoning nor retries
automatically.

To exercise the real text route separately from the mocked SDK and Ollama
fixtures, explicitly install `qwen3.5:9b-q4_K_M` on private loopback
(`127.0.0.1:11434`) and run `NOMNOMCAM_TEST_LOOPBACK_DIALOGUE=1 dotnet test
tests/NomNomCam.Api.Tests --filter FullyQualifiedName~PrivateLoopbackModel`.
These opt-in authenticated tests use synthetic draft rows, not photos or a
real account. They check the correction, paraphrase and read-only questions
above without applying or logging a meal.
To exercise just the two qualitative questions, filter on
`PrivateLoopbackModelWritesQualitativeMealExplanationsInItsOwnWords`. It compares
the actual model's prose with the mounted API's `answer.message`.

### Comparing two photo proposals

`POST /api/v1/drafts/{draftId}/review-comparison` is a separate, optional user action, not part of Analyze, Chat, Apply or Log.
Send the same private session, Origin and CSRF header as Analyze. Use multipart fields `baseRevision`, `image` (the same file),
`candidateA` and `candidateB`. Each candidate is a **text** field containing UTF-8 `JSON.stringify({document, proposalToken})`
from a different unmodified Analyze reply; do not send a preview, filename for the JSON field, model identity, chats or other fields.
The cap is 10 MiB for the image, 256 KiB per JSON field, and 8 KiB for framing. Other routes keep their original limits.

The default reviewer is the local Analyze photo profile. Only after the user explicitly agrees to send the photo
and differing estimates to GitHub for **this review** should the client include the [provider and model headers](#optional-github-copilot).
The selected model must be JPEG-capable and authorized for this account; a previous Analyze consent, selecting a
model in settings, or connecting an account is not review consent. A failure never sends the photo to a different model.

The server verifies both 15-minute proofs against the same account, draft, revision, document and sanitized image.
Only newly issued photo proofs have a comparison basis; old proofs and signed chat edits still work for their original
PATCH/chat purpose. The basis is inside encrypted proof evidence, scoped to this draft and revision, never stored or logged.
One photo quota slot covers the review, under the Analyze deadline. At most one generation receives the sanitized JPEG and
the differing **new** rows (name, included, estimated portion), labelled A and B. Matching rows, saved diary foods, IDs,
titles, dates, locations, nutrition, original tokens and prior conversations are not sent. If the options agree on these
fields, the server returns `uncertain` without sending the photo to a model.

An eligible model can recommend `a`, `b` or `uncertain`; `reason` and `checks` are bounded, predefined plain phrases.
The server rejects unsupported claims or a stated difference absent from the authenticated rows. A suggestion does
not prove nutrition, amounts or accuracy. **Reviewer suggestion—not applied**: ignore it or choose either original estimate.
Review never regenerates the estimates, selects one, changes the draft, logs a meal, keeps a photo or stores a comparison.

### Troubleshoot an unusable suggestion

**First identify which request failed.** Checking GitHub models is a catalog read; it sends no
photo and tests neither generation access nor billing. After one-time consent, **Analyze photo**
first prepares an unlogged draft if needed (`POST /drafts`), then submits the image for that draft
(`POST /drafts/{id}/analyze`). A failure at `create-draft` means the photo was not submitted.
The selectable **Support:** line identifies the stage, whether the browser received a notebook
problem (`api`), an HTTP error without that problem (`http`), or an invalid success response
(`response`). A `browser` failure isn’t an HTTP status. Copy just this line; it can include a
notebook request ID, but never a draft URL, filename, photo, credentials, or raw provider reply.

**HTML 504 Gateway Time-out is not JSON `504 ai_timeout`.** With an HTML 504, a gateway stopped
waiting. The browser cannot tell whether the model finished, whether credits were used, or which
upstream was slow. A bare 502 likewise does not identify a model-output failure. Nothing is retried
or applied automatically. Keep editing the unlogged draft; any new hosted send requires consent.
For operators, check which location actually matches the mounted Analyze POST and whether there is
another proxy in front. The [nginx example](../deploy/nomnomcam.nginx.conf.example) uses a **130s
upstream read timeout** for that route, so the **120s** server photo deadline can return a problem
(browser budget **125s**). These are not measurements of the failed request. Check the effective
route, upstream availability and error interception rather than raising global timeouts.

**A notebook `502 ai_invalid_output` is different.** Its allowlisted photo problem type, under
`urn:nomnomcam:problem:photo-review-`, narrows the failure:

| Type suffix | Meaning | Next step |
|---|---|---|
| `model-response` | The model returned an unexpected reply. | Enter the food by hand, or ask the notebook operator to check model compatibility. |
| `tool-activity` | The reply requested tools or contained tool metadata the notebook couldn’t verify as empty. | No review was accepted. Tool access must remain disabled. |
| `no-final-text` | No complete final text was returned. | No review was accepted; keep editing the draft. |
| `truncated` | The model stopped before it finished the review. | Try a photo of just one plate, or enter the food by hand. |
| `invalid-proposal` | The suggestions did not pass the app's checks. | Try a clear photo of one plate, or enter the food by hand. No suggestions were applied. |

On v0.9.0, hosted `model-response` was raised **before** proposal JSON validation: a missing/textless
final reply, requested/observed tools, or any `serverTools` object. Runtime 1.0.122 can attach
`{"provider":"openai-responses"}` even to an ordinary final text response with no tool use. The
pinned schema requires a provider string; it does not enumerate tags that prove tool-free output.
Only that verified Responses marker is accepted, after checking the original event for tool data.
Unknown fields and other provider tags fail closed.
A present but conflicting final model is rejected; if attribution is omitted, the exact managed
session model, effort and singleton allowlist must still be confirmed. A problem type alone
cannot establish which shape a particular private reply had.

JSON `413 request_too_large` and `415 unsupported_image` reject the input. A bare/HTML `413` may
instead come from an intermediary; the example’s Analyze location permits `10248k` (10 MiB plus
multipart framing), while the app still enforces its own image limits. Changing body size will not
repair a `502` or `504`. JSON `504 ai_timeout` means the notebook reported a deadline/timeout.

### Dedicated Compose profile (CPU)

For an approved published app digest, follow the
[production runbook](operations.md#optional-local-inference) instead of
the development commands below.

`compose.ollama.yaml` runs a CPU-first Ollama image pinned by digest, on an
internal bridge with its own volume and **no published Ollama port**. Model
storage is not shared with the diary. Seed it manually while the inference
service is stopped. The disposable installer has registry egress but binds
its daemon to its own loopback, without exposing a port:

```sh
docker compose --env-file .env.example \
  -f compose.yaml -f compose.ollama.yaml --profile local-ai create ollama
docker run --rm \
  -e OLLAMA_HOST=127.0.0.1:11434 -e OLLAMA_NO_CLOUD=1 \
  -v nomnomcam-ollama-models:/root/.ollama \
  --entrypoint /bin/sh \
  ollama/ollama:0.40.19@sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4 \
  -ec 'ollama serve & server=$!; trap "kill $server" EXIT;
       for try in 1 2 3 4 5; do ollama list >/dev/null 2>&1 && break; sleep 1; done;
       ollama pull "$1"' -- "${NOMNOMCAM_OLLAMA_MODEL:-qwen3.5:latest}"

NOMNOMCAM_LOCAL_AI_ENABLED=true docker compose --env-file .env.example \
  -f compose.yaml -f compose.ollama.yaml --profile local-ai up --build --wait
```

For an already managed DevBox Ollama, use the
[private bridge option](operations.md#existing-devbox-daemon-on-a-named-private-bridge)
**instead**. The app talks to the actual daemon at
`http://desktop-ollama:11434` on the named private bridge, not to the
desktop loopback relay.

### Known-image smoke

1. Use a disposable account, synthetic inbox and a non-holdout image you own
   or can use under license. Record the app commit, Ollama version, actual
   full model digest (even without a configured pin), machine/CPU mode and
   image provenance. Check `ollama list` and `ollama show <tag>` in the
   isolated Ollama instance; verify both route statuses in the mounted API.
   An installed model's capabilities are not an accuracy score.
2. Create an empty draft, POST the image and revision, then verify the response
   against the photo contract and inspect `preview` for estimated portions,
   excluded background, and honest unknowns. Pass the photo proposal as the
   chat source and send the serving-spoon contrast above with no context.
   Verify the rice-only clarification, then send a measured amount. Verify
   only rice changes and a subsequent edit can use the new working preview.
   Do not retain the image, cookies, OTP, transcript or raw model output in
   release evidence.
3. GET the draft/history and check nothing changed without PATCH/confirm. Stop
   your disposable processes. Real-model smoke is a feasibility check, not
   the W6 held-out evaluation.
