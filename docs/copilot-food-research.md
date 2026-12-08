# Research a public food with Copilot

**This is USDA reference retrieval, not general web search.** The app can ask
USDA FoodData Central for current public records, then optionally ask one
connected GitHub Copilot model which retrieved names fit. It does not browse
restaurants, copy search-engine summaries, or estimate your portion. A branded
label is not evidence that you ate that product. Local catalog search and
model-assisted interpretation of local food names do not invoke this feature.

## Why there is no general-web toggle

Checked 2026-12-07:

- The Copilot CLI 1.0.121 built-in GitHub MCP guide describes policy-dependent
  web search **in the signed-in CLI**. It does not document a general-web tool
  name, input/result schema and entitlement for third-party SDK applications.
- The [SDK MCP guide](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/mcp)
  documents remote servers and tool allowlists. The [official remote GitHub MCP
  inventory](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md#additional-remote-server-toolsets)
  for `https://api.githubcopilot.com/mcp/` documents GitHub support-doc search.
  Searching support docs, repositories, code or users is not public web search.
  A read-only/all toolset is not a search-only API.
- The pinned [Microsoft.Copilot.SDK 2.0.9](https://www.nuget.org/packages/Microsoft.Copilot.SDK/2.0.9)
  uses the [multi-tenant Empty mode](https://github.com/microsoft/copilot-sdk/blob/main/docs/setup/multi-tenancy.md)
  and an [explicitly authorized GitHub connection](github-copilot-connection.md).
  Policy, exact-model qualification, no ambient login, all tool exclusions, and
  the isolated in-memory session filesystem are unchanged.

Consequently this release does **not even send MCP discovery requests**. There
is no qualifying public-web contract against which to validate an advertised
tool, even if a listing claims the name `web_search`. No URL fetcher, CLI
identity, undocumented exchange, or extension is substituted. Public-web
capability is false. No live personal account or Copilot entitlement was tested.

## Operators

Off by default. Configure the [account connection](github-copilot-connection.md)
first. Each participating owner must either connect My Copilot or be allowed to
use Notebook Copilot; model use requires an eligible exact model on that source. The recipient of
the public lookup is **USDA**, not GitHub or Gemini. No Gemini or additional
paid search key is required.

| Compose environment | ASP.NET configuration | Value |
|---|---|---|
| `NOMNOMCAM_COPILOT_FOOD_RESEARCH_ENABLED` | `NomNomCam:CopilotFoodResearch:Enabled` | Explicit `true` |
| `NOMNOMCAM_FDC_API_KEY` | `NomNomCam:CopilotFoodResearch:FdcApiKey` | Operator's free [data.gov key for FDC](https://fdc.nal.usda.gov/api-guide/), kept in server secrets |

Recreate the service after configuration changes. For an **optional small
trial**, USDA documents a public `DEMO_KEY` (30 requests/hour, 50/day per IP);
this is not automatically used for app retrieval. Use the operator's own free
key for deployment. Do not copy secrets, GitHub codes, request bodies, or
review tickets into logs, screenshots or issues. Keep request-body recording
and sensitive-header capture off in reverse proxies and monitoring.

Only the two fixed HTTPS read operations in the
[USDA API specification](https://fdc.nal.usda.gov/api-spec/fdc_api.html)
are called by the source client:

1. `POST https://api.nal.usda.gov/fdc/v1/foods/search` with the reviewed query,
   page size 3 and the four public food-data types.
2. `POST https://api.nal.usda.gov/fdc/v1/foods` with up to three positive IDs
   **from that search**, standard nutrient selectors, and full format. Missing
   or unusable records are not invented. This POST retrieves records, not writes.

The [api.data.gov API-key header](https://api.data.gov/docs/developer-manual/)
goes only to the USDA service. No redirect, proxy, cookies, GitHub token,
activity propagation, app account identifier, or caller-selected destination.
Raw responses are bounded to 512 KiB per call and never enter a model prompt.
Attribution: U.S. Department of Agriculture, Agricultural Research Service,
FoodData Central (public-domain/CC0 data). Citations link to USDA's documented
individual food-detail API by actual returned ID with the public demonstration
key, **not** the operator key. Opening that link is a separate browser action;
USDA's public demonstration quota may apply.

## Two deliberate actions

In **Menu photo or text → Published source research → USDA records with optional GitHub Copilot comparison**,
`CopilotFoodResearch({disabled})` takes **no** query, photo, draft, history, or mutation callback.
Only the selected public-source panel is mounted; it is never a failure path from local or Google search.
Opening it checks local configuration/connection; typing never contacts a
provider. The field begins empty. Enter only a public food, filling and/or brand
(2–72 characters, up to 8 words). Do not enter private names or meal notes.

All paths below are under `/api/v1/food-research/copilot`, require a live
NomNomCam session, and return `private, no-store`. Both POSTs require the
normal same-origin and CSRF proof, exact JSON fields and per-action consent.
They share the existing account inference budget (one active action/owner,
eight text actions/minute; host concurrency two). Neither is retried.

| Method | Input | Result |
|---|---|---|
| `GET` | None | `{referenceAvailable, webSearchAvailable:false, reason:"ready"\|"disabled"\|"not_connected"}`. No network probe or proof of entitlement. |
| `POST /references` | `{publicQuery, confirmed:true}` (512-byte limit) | `{references, reviewTicket}` within a 12s budget. No model call. |
| `POST /compare` | `{reviewTicket, model, confirmed:true}` (10 KiB limit) | `{matches:[…]}` within a 45s budget. Only distinct retrieved IDs, in possible-match order, or empty. No new retrieval. |

The first confirmation names USDA and shows the exact outgoing query. Each
record contains `{id,name,kind,brand,sourceUrl,serving}`. `kind` distinguishes
`branded`, survey `dish`, and generic `reference`; `brand` and `serving` can be
null. **Only** a branded detail with a numeric source serving size and known
mass/volume unit can report a serving: `{size,unit,caloriesKcal,proteinG,carbsG,fatG}`.
Nutrition fields come only from the source's `labelNutrients` for that serving.
Unknown is null, never zero. No per-100 g conversion or generic dish estimate.

All three routes take the optional `X-NomNomCam-Copilot-Source` header,
`personal` (legacy default) or `notebook`. Do not send general inference
headers: `model` remains in the confirmed compare body.
If records exist, a protected five-minute ticket binds the public query and
candidate identity fields to this owner, browser session **and billing source**. It is not a
capability to run tools. The user can read citations without running Copilot.
Model listing is a separate explicit account metadata read with no food input.
Before the second POST the user sees the exact model, query, candidate
IDs/names/kinds/brand fields, and possible Copilot credit use. The tool-free
model receives only those public fields and can only select IDs, not author
citations, URLs, nutrients, instructions, or prose. Refusal, unknown IDs,
invalid output, missing source and policy failures do not switch providers.

There is no research table, meal write, proposal token usable in the diary,
or automatic incorporation. The existing account connector may maintain an
expiring authorization during a user-approved GitHub request. Disconnecting
cannot recall an already-sent request.

### Optional smoke (only after the user authorizes the app connection)

Use an operator test notebook, **not** a developer's existing CLI/browser login.
Check that ordinary or unsuccessful local searches cause no remote lookup.
Select the USDA/Copilot method, type a public term such as `bean taco`, and
cancel the first confirmation: there should be no lookup. Then approve USDA,
inspect the record types and source links, and stop there to avoid any model
charge. Only if the account holder explicitly agrees: list the account's
models, select one, review the exact external fields and credits, then send.
Confirm that only returned IDs are suggested and no diary rows change. If a
connection, policy or model is unavailable, stop; use local lookup instead.
Automated qualification uses synthetic account/SDK/source fixtures only.
