# Optional local photo and edit proposals (W4)

The private diary works without AI, including readiness, manual editing and
confirmation. W4 adds authenticated API routes, not a browser UI or an accuracy
claim. Ollama must be an operator-controlled local service; no fallback,
automatic download, cloud account, conversation history or tool invocation.

## Editor contract

All paths below are under `/api/v1` on the configured mount. Start with the
current **saved** draft, including its `revision` and item `id`s. The two
read-only POSTs still require the session, same `Origin` and `X-CSRF-Token`.

| Route | Request |
|---|---|
| `GET /inference/availability` | `{ analyzePhoto, proposeEdit }`, each `{ available, code, guidance }`. Poll on demand, not with every diary load. |
| `POST /drafts/{draftId}/analyze` | `multipart/form-data`: exactly one `baseRevision` decimal integer field and one file part named `image`. Let the browser set the boundary. Still JPEG/PNG/WebP only, 10 MiB and 24 megapixels maximum. |
| `POST /drafts/{draftId}/chat` | JSON `{ baseRevision, message, context? }`. Message ≤600 characters; body ≤8 KiB. See below. |

Chat context is `{ intent?, selectedItemId?, portion? }`. Use a saved item ID
with one chosen `intent`: `setPortion`, `replaceFood`, `include`, `exclude`,
`removeItem`, or `addItem` (no item ID). With a declared intent but no ID the
server may bind one unambiguous food name in the message. Otherwise it asks
for the row/action. Match only one target. For add/replace, name the new food
in the message, e.g. `Replace rice with tofu`. A row with pinned manual
nutrition must be replaced manually so its nutrition can be reviewed.

For `setPortion` or `addItem`, supply an exact `portion: { quantity, unit }`
chosen by the user, or one supported measurement in text, for example
`Set rice to half a cup`:

```json
{
  "baseRevision": 7,
  "message": "Set rice to half a cup",
  "context": {
    "intent": "setPortion",
    "selectedItemId": "f716c1fb-04c6-40ea-bd74-add493e35b1b",
    "portion": { "quantity": 0.5, "unit": "cup_cooked" }
  }
}
```

`Two serving spoons` is not a measurement: show `question` and offer the
editable `suggestedPortion` (the current quantity, not a conversion) and listed
`units`, or keep editing manually. Send another standalone message/context, not
a transcript. Setting a portion never changes inclusion or another row. An
explicit `include` that would double-count a whole dish asks for clarification
rather than excluding another row.

Both POSTs return `{ schemaVersion, baseRevision, decision, proposal, preview,
document, proposalToken, question }`. The version is `photo-proposal.v1` or
`edit-proposal.v1`. On `clarification`, only `question` is non-null among the
result fields. On `proposal`:

- Show photo `proposal.groups[].components`, `assumptions`, `questions`,
  estimated ranges and background separately. Photo proposals **append** rows;
  they never change prior items. Background and alternative wholes do not
  contribute to totals. In `preview`, appended IDs appear in group/component
  order. Exact apply retains those IDs; new items in `document` omit `id`.
- Use `preview` for authoritative nutrition and origins, not model estimates of
  calories. The local catalog is used only for compatible known foods/units;
  unknown nutrition stays `null`. Show `estimated` name/portion/inclusion or
  grouping separately from manual choices. Unmatched included rows require
  nutrition or exclusion before confirm. Free-text assumptions and questions
  are for review and aren't copied into storage.
- To accept the proposal **as shown**, PATCH the existing W2 draft with
  `{ expectedRevision: baseRevision, document, proposalToken }`. The token
  binds that exact document to the account, draft and revision, is valid for
  15 minutes on the issuing process, and contains no photo or transcript. For
  edited suggestions, use an ordinary PATCH with no token. In either case
  use the returned draft (and its IDs) for further edits. Then, separately, the
  user may confirm with the current revision and an idempotency key.

A stale request or late reply receives `409 draft_revision_conflict`; reload
the draft. No POST updates a draft or extends its expiry. Unsupported uploads
receive `415 unsupported_image` plus conversion guidance; oversized uploads
receive `413 request_too_large`. Handle `408 ai_input_timeout`, `429 ai_quota`,
`503 ai_busy`/configuration/offline states, `502 ai_invalid_output` and
`504 ai_timeout` by keeping the manual editor intact. Use plain text for all
answers and candidate names.

## Operator setup

`NomNomCam__AI__Enabled` and `NomNomCam__AI__CloudAllowed` default to `false`.
Leave cloud disabled. Each enabled route must be assigned a profile:

```text
NomNomCam__AI__Enabled=true
NomNomCam__AI__CloudAllowed=false
NomNomCam__AI__Routes__AnalyzePhoto=local
NomNomCam__AI__Routes__ProposeEdit=local
NomNomCam__AI__Profiles__local__Driver=Ollama
NomNomCam__AI__Profiles__local__Endpoint=http://ollama:11434
NomNomCam__AI__Profiles__local__Model=qwen3-vl:2b-instruct
NomNomCam__AI__Profiles__local__Digest=sha256:afc393e3572c07db0bc84aa460d928a16c75f3fbb9ca9e0dccc4fbd2dafb573e
NomNomCam__AI__Profiles__local__Threads=4
```

The endpoint is an HTTP origin with no path, credentials or query, using a
loopback/private literal address or single-label private DNS name. Resolution
and connections must stay private; proxies and redirects are disabled.
Ollama must run with `OLLAMA_NO_CLOUD=1`, without debug/payload logging. Only
explicit, locally installed tags and an approved SHA-256 digest are accepted.
`/api/tags` verifies the installed tag/digest; `/api/show` checks local chat
completion and, for analysis, vision. `ai_model_not_installed`,
`ai_model_digest_mismatch`, `ai_model_not_local`, `ai_vision_required` and
`ai_completion_required` are different from `ai_unavailable`. The client does
not receive configuration details. A tag change requires explicit review and
restart with the correct digest; an unqualified route stays unavailable.
The [2B Instruct tag](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct)
is Apache-2.0 and distinct from `qwen3-vl:2b`, which resolves to the thinking
variant and did not return complete JSON within the output budget in the smoke.
`Threads` sets the Ollama CPU worker count (1–16, default 4). Match it to
the cores assigned to the Ollama process; auto-detection can oversubscribe a
CPU-affinity-restricted runner.

Inference is capped at two host jobs plus two waiting, at most one outstanding
job per account, with eight suggestion requests (at most three photos) and
twelve availability requests per account per minute. Queue wait is at most
two seconds; sending a photo is capped at 20 seconds. Total budgets are 120
seconds for photo, 45 for chat. Three transient provider failures open a
profile's breaker for 30 seconds; the next request can probe it. Photos are
decoded only after size/header checks, oriented and rendered to a fresh JPEG
(longest edge ≤1600) and never stored. The app records operational codes and
timings, not photo data, text, OTPs, raw models' responses or endpoint URLs.

### Dedicated Compose profile (CPU)

`compose.ollama.yaml` provides a CPU-first, digest-pinned Ollama on an internal
bridge, its own volume and **no published Ollama port**. Model storage is not
shared with the diary. Seed it manually while the inference service is
stopped. The disposable installer has registry egress but binds its daemon to
its own loopback, without exposing a port:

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
       ollama pull qwen3-vl:2b-instruct'

NOMNOMCAM_LOCAL_AI_ENABLED=true docker compose --env-file .env.example \
  -f compose.yaml -f compose.ollama.yaml --profile local-ai up --build --wait
```

For an already managed DevBox Ollama, use your own overlay **instead** of
starting the Ollama profile. Add the NomNomCam container to the existing
dedicated private bridge (in Compose, `external: true` and
`name: ${DEVBOX_OLLAMA_BRIDGE}`) as well as `default`, and set the profile
endpoint to its operator-provided bridge alias, e.g.
`http://devbox-ollama:11434`. Keep DevBox's network and service unchanged. Do
not attach to a public/shared multi-tenant bridge or expose port 11434.

### Known-image smoke

1. Use a disposable account, synthetic inbox and a non-holdout image you own
   or can use under license. Record the app commit, Ollama version, full
   digest, machine/CPU mode and image provenance. Check `ollama list` and
   `ollama show <tag>` in the isolated Ollama instance; verify both route
   statuses in the mounted API. An installed model's capabilities are not an
   accuracy score.
2. Create an empty draft, POST the image and revision, then verify the response
   against the photo contract and inspect `preview` for estimated portions,
   excluded background, and honest unknowns. Separately test a known rice-only
   chat edit and verify only its selected row is proposed. Do not retain the
   image, cookies, OTP, transcript or raw model output in release evidence.
3. GET the draft/history and check nothing changed without PATCH/confirm. Stop
   your disposable processes. Real-model smoke is a feasibility check, not
   the W6 held-out evaluation.
