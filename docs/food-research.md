# Looking up a public food name

The local catalog needs **no model, web search, account with Google, or API key**. A local catalog record can already cite USDA or a published restaurant source. Interpreting a food name to find local records is different from searching the web. Nothing here gives Ollama, GitHub Copilot, meal chat, or photo analysis a web tool or a fallback.

In the signed-in web menu lookup, the **Google food research** section is for a chosen **Published source research** lookup, not a local catalog search. Its public-name field starts **blank**, even if you searched the diary, selected a photo, or pasted menu text elsewhere. Type a dish, brand or restaurant name, such as `pork xiao long bao`, then **Review public name**. Editing it revokes that review.

| Choice | Where the name goes | Cost and outcome |
|---|---|---|
| Stay in the local catalog | Nowhere outside NomNomCam | Use the catalog normally. No commercial model or Google setup. |
| **Open Google Search** | Your browser opens Google’s own results in a new tab; only the reviewed term is in the link, with no diary referrer. Google sees a normal browser visit, which can include your Google cookies and IP address. | **No NomNomCam API key or API charges.** Google decides what to show, including whether there’s an AI Overview. NomNomCam cannot request, read or import that Overview. |
| **Send reviewed name to Gemini** (operator opt-in) | The server sends the reviewed name, fixed food-research instructions, and its own API credential to Google. No photo, diary account ID, history, notes, location, draft or portion is included. | Separate **Gemini Developer API** usage. One generation can issue **multiple billable searches**, including searches not listed in the result. Model, tier, region, account, quotas and pricing matter; a consumer Search/Chrome session or subscription does not confer API entitlement or make it free. |

Research helps you **find a source**, not establish nutrition facts. Read the actual manufacturer's or restaurant's published label or independently select a USDA reference. Check the serving and units. Neither the result nor clicking a source adds, edits or logs a meal. Don’t use research for medical advice.

## Optional configuration for an eligible operator

**Leave this off for a personal consumer or all-ages diary.** Under the [Gemini API terms, including Grounding with Google Search](https://ai.google.dev/gemini-api/terms#grounding-with-google-search), API use is for developers building for professional/business purposes, not consumer use. The operator must be 18+, own and operate the application, serve eligible regions, and not offer it in a service directed towards or likely to be accessed by under-18s. A checkbox alone is **not** an access policy. Limit access appropriately. Google requires Paid Services when making API clients available in the EEA, Switzerland or UK. Review the current [available regions](https://ai.google.dev/gemini-api/docs/available-regions), [pricing](https://aistudio.google.com/docs/pricing), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) and [client guidelines](https://support.google.com/adsense/answer/10926790) yourself.

1. If eligible, arrange a dedicated Cloud project, API access and billing as required. Check that the **specific model supports Google Search grounding** and that your project can use it. Set quota limits where available and monitor costs in Cloud Billing; application request counts are **not** a billing meter. See [grounding/model support](https://ai.google.dev/gemini-api/docs/generate-content/google-search) and [API key setup, restrictions and rotation](https://ai.google.dev/gemini-api/docs/api-key).
2. Put the key in a private, precreated file **outside the repository, web root and diary backup**. Use a project-restricted credential for the Gemini/Generative Language API. No client build variable, personal CLI login, plaintext Compose environment key, or credentials in a URL. Never enable request/response-body, key-header or external-link-click logging in a reverse proxy, APM or session recorder.
3. Configure the **API process** (restart/recreate it on configuration changes):

   | Server setting | Value |
   |---|---|
   | `NomNomCam__FoodResearch__Google__Enabled` | `true` to opt in. Absent/false is off; no startup probe. |
   | `NomNomCam__FoodResearch__Google__Model` | Explicit allowlist: [`gemini-3.1-flash-lite`](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite), or [`gemini-2.5-flash-lite`](https://ai.google.dev/gemini-api/docs/models/gemini-2.5-flash-lite) for eligible existing projects. No default, auto-detection or fallback. |
   | `NomNomCam__FoodResearch__Google__ApiKeyFile` | Absolute server-side path to that read-only credential file. No endpoint setting. |

   **Compose example:** use the private installation layout from [Operations](operations.md). Supply the key separately as `${DOCKER_DATA}/nomnomcam/secrets/google-food.key`, owned by the configured container UID:GID, mode `0400` or `0600`, in a private directory. Use your existing Compose stack and add the overlay last, for example:

   ```sh
   export NOMNOMCAM_GOOGLE_FOOD_MODEL=gemini-3.1-flash-lite
   docker compose -f compose.production.yaml -f deploy/compose.food-research.yaml up -d --wait
   ```

   Keep any existing auth/SMTP overlays in your command. This adds only nonsecret settings and one read-only file bind, not a Google sidecar or shared login. Do **not** add the overlay for ordinary use. To disable, remove it and recreate the service; revoke or rotate the project key if needed. No research data needs migration or removal.

4. Selecting the research method makes **no research request**. Reviewing the public name checks local configuration only. Even if configured, each lookup requires the exact public name, an adult user’s per-use consent, and an explicit send. **Google stores grounding prompts and outputs for 30 days** for grounding/debugging/testing under its terms. Other Google data-processing terms apply according to the service/tier. Leaving or clearing research discards the local view; a request already sent can still be processed and charged.

## API, display and failure boundaries

The authenticated `GET /api/v1/food-research/google` returns only `{ "configured": boolean }` (not a health probe). A same-origin, session/CSRF-protected `POST` to the same path accepts only `{ "query": "pork xiao long bao" }`. No query string, account selector, history ID, raw prompt, file, model, key or destination can be submitted. Input is limited to 1 KiB of UTF-8 JSON, 2–80 characters, at most ten words, letters/numbers and limited name punctuation. Do not type confidential or personal information.

One app request goes to the fixed `https://generativelanguage.googleapis.com/v1beta/models/{allowlisted-model}:generateContent` endpoint with only the `google_search` tool. No proxy, redirects, cookies, trace propagation, app retries or local/catalog fallback. There is a 20-second deadline and a 96 KiB response bound. Each instance allows one active lookup per account, three per account per ten minutes, four at once across accounts, and at most 30 requests per hour across accounts. In-memory counters contain no search text and reset on process restart. These limits **do not cap Google's billable searches**. All API responses use `private, no-store`.

The display is ephemeral, for the requesting user only:

- Require a completed, single plain-text part, web grounding supports/chunks, and all associated Search Suggestions. The [REST schema](https://ai.google.dev/api/generate-content#Segment) defines citation offsets in UTF-8 **bytes**; verify the exact quoted segment, convert to UTF-16 indices, and show inline citations and the source list. Never interpret model prose as HTML. Clicks open the original, provider-supplied HTTPS grounding redirect directly, without app redirects or tracking. The server never fetches a citation or suggestion.
- Preserve the provider’s suggestions and branding. Only the exact empty presentation skeleton (styles + inline Google logo, no network resources) audited from [Google’s REST cookbook, pinned revision](https://github.com/google-gemini/cookbook/blob/04f46af3e188b76c4811a08e6ba8c21f52a63180/quickstarts/rest/Search_Grounding.ipynb) is supported. Server and browser independently check its SHA-256. All supplied chip labels must agree with `webSearchQueries`; links are limited to Google’s opaque `vertexaisearch.cloud.google.com/grounding-api-redirect/` format. Only that verified skeleton is rendered in a separate shadow tree; the original labels/links/spacing are reconstructed as text and anchors. No arbitrary style, script, pixel, iframe, consumer search HTML or scraped content. See Google’s [Search Suggestions display requirements](https://cloud.google.com/vertex-ai/generative-ai/docs/grounding/grounding-search-suggestions) and the [Developer API terms](https://ai.google.dev/gemini-api/terms#grounding-with-google-search).
- A missing key, unsupported/retired model, quota or upstream failure, missing grounding, mismatched citation, unknown widget, unsafe URL or unsupported additional attribution displays **no grounded result**. Do not silently drop or restyle required suggestions, return model-only text as a success, or retry. The reviewed term remains available for the ordinary Google link. A template change requires a new audit and tests, not a weaker sanitizer.
- No research history, link collection, training, URL crawling, agent input, catalog/draft attachment, click tracking, background Google loads or raw provider diagnostics. The app does not intentionally cache query/results or copy them to storage or a database. Google and destination sites have their own policies; browser history of sites you open is separate.

Verification uses an in-process synthetic HTTP handler, real test accounts/CSRF and disposable SQLite. The standalone mounted browser test intercepts all traffic, uses synthetic result metadata, and inspects (but never follows) Google links in Chromium/WebKit. No Google account, key or paid live request is needed or claimed.
