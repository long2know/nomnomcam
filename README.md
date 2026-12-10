# NomNomCam

NomNomCam 1B is a private meal diary for the web. Sign in with an email code in
**Account**, then choose **Open diary**. **Today** shows confirmed meals
and server-calculated totals in your account’s time zone. **Add Meal** accepts
manual nutrition or [local food references by dish, filling or brand](docs/food-reference-search.md) and portions.
Saving a draft does not log it.
**History** lets you filter confirmed meals by date, open details, save a
correction, or delete a meal after confirmation. See the
[browser identity guide](docs/identity-w1.md) and
[diary API contract](src/NomNomCam.Api/Diary/README.md).

Can't find a dish? [Public food research](docs/food-research.md) offers a
reviewed **Open Google Search** link without an app key or API charge.
Google decides whether to show an AI Overview. Eligible operators may separately
enable **Gemini with Google Search** for consented, source-linked viewing;
its API usage is not the same as a browser search. Neither option logs food.

The [photo and chat beta](docs/photo-edit-w5.md) adds **Use a photo** and **Chat
about this meal** to the signed-in editor. Analyze a selected photo or ask about one
saved row, review the proposal, and choose whether to apply it to the draft.
**Log meal** or **Save correction** is separate and explicit. AI is off by
default. Configured Ollama remains local by default. Operators may separately enable
[Notebook Copilot, My Copilot for personal connections, or both](docs/github-copilot-connection.md).
Operators can also configure an [Azure OpenAI deployment](docs/operations.md#azure-openai-for-meal-photos-and-chat) without a GitHub connection.
In **Add Meal → Meal photo → Photo model**, choose **Azure OpenAI** and approve one sanitized photo for the operator’s image-capable deployment. The operator pays. Chat follows the working estimate unless overridden and asks separately before sending text, never the photo.
Notebook access normally uses an allowlist. An organization can instead explicitly fund every verified signed-in user, including future signups.
Hosted requests require an explicitly selected connection and model.
There is no automatic cloud or local fallback.
The selected photo and its review stay in the open editor tab; analysis is
transient and chat transcripts are not stored. To revisit a photo, check
**Keep photo with logged meal** and choose **Log meal**, or attach it from a
confirmed meal. Only a sanitized copy is kept on your private server; you can
replace or remove it from meal detail. Keeping a photo, manual entry and core
readiness work without a model. **Log meal** can record foods with unknown
amounts or nutrition. The diary shows known nutrients as a partial subtotal;
missing values are never counted as zero. Estimates need review; the
[holdout evaluation](docs/model-qualification.md) is separate from smoke tests.

The guest notebook works without an account or API. Its sample changes only
cooked rice from one cup to half a cup: the illustrative estimate falls by
**100 kcal, 22 g carbs, 2 g protein, and 0.2 g fat**. The sample cannot be logged
and resets on reload.

## Run the container

The following instructions build the container locally for development. For
production, use the [operations runbook](docs/operations.md) instead.

Use Docker with Compose v2 (`up --wait`), then open
<http://127.0.0.1:8920/nomnomcam/>:

```sh
docker compose --env-file .env.example up --build --wait
node tools/w0-smoke.mjs http://127.0.0.1:8920/nomnomcam
```

For browser smoke, install the pinned Playwright headless shell and point the
client tests at the running host:

```sh
(cd apps/client && npm ci && PLAYWRIGHT_BROWSERS_PATH="$PWD/.browser-cache" npm exec -- playwright-core install chromium --only-shell)
W0_URL=http://127.0.0.1:8920/nomnomcam npm --prefix apps/client run test:web
```

The browser opens direct routes and checks the rice correction and reset.
Stop the service with `docker compose --env-file .env.example down`.
Compose binds loopback only; set
`NOMNOMCAM_PORT` to override `8920`. The ASP.NET runtime listens on `8080`,
without root or extra capabilities. The isolated `nomnomcam-data` volume holds
the application SQLite database. The guest notebook needs no credentials,
SMTP, or external services; passwordless sign-in is unavailable unless configured.

`BASE_URL` defaults to `/nomnomcam`, can be `/` for the root, and otherwise
must contain slash-separated segments of ASCII letters, numbers, `_` or `-`.
One trailing slash is normalized away for non-root paths. Change it at build
and runtime together, for example
`BASE_URL=/preview/nutrition docker compose --env-file .env.example up --build --wait`.
The server refuses to start if the generated `wwwroot/build-base.json` disagrees
with its runtime base or if the exported entry scripts or fixture are invalid.
Under `BASE_URL`, the SPA entry is served for `GET` and `HEAD` on `/`,
`/add-meal`, `/history`, `/sample`, `/account`, and `/meal/<id>` where `<id>` is a
canonical lowercase, hyphenated UUID. Private Today, Add Meal, and History links
use `?diary=1` on those same paths. There is no catch-all for unknown paths
or missing assets.

### Try the signed-in diary locally with Mailpit

Use the development overlay only with disposable local data and synthetic
addresses such as `me@example.test`. Do not use a release database or key.
With the pinned browser installed as above, run:

```bash
compose=(docker compose --env-file .env.example -f compose.yaml -f compose.mailpit.yaml --profile mailpit)
"${compose[@]}" build
"${compose[@]}" run --rm --no-deps --entrypoint sh nomnomcam -eu -c \
  'umask 077; if [ ! -e /data/identity.key ]; then head -c 32 /dev/urandom | base64 > /data/identity.key; fi'
"${compose[@]}" up --wait
W3_URL=http://127.0.0.1:8920/nomnomcam W3_MAILPIT_URL=http://127.0.0.1:8025 npm --prefix apps/client run test:e2e
```

For manual sign-in, open [Account](http://127.0.0.1:8920/nomnomcam/account) and
get the one-time code from [Mailpit](http://127.0.0.1:8025). The browser tests
use real mail and the private diary API, including draft, log, correction,
and deletion flows. Stop the overlay with `"${compose[@]}" down` in the same shell.

### Enable the local photo/chat beta

Follow the [dedicated Ollama seeding instructions](docs/inference-w4.md#dedicated-compose-profile-cpu)
to explicitly install the pinned local model. Then add the model profile to
the signed-in development stack above:

```bash
local_ai=("${compose[@]}" -f compose.ollama.yaml --profile local-ai)
NOMNOMCAM_LOCAL_AI_ENABLED=true "${local_ai[@]}" up --build --wait
```

In **Add Meal**, try **Meal photo** with a disposable JPEG, PNG, WebP or
[supported phone photo](docs/photo-edit-w5.md#which-still-is-selected), or
save a draft and use **Ask for an edit**. No model port is published. Stop the
stack with `"${local_ai[@]}" down`.

### Deploy the final image from GHCR

After release publication, the production Compose starts the GHCR image
with the same `.env` workflow as Game Portal. From the release checkout:

```bash
cp -n .env.example .env
chmod 0600 .env
# Edit .env and substitute its DOCKER_DATA path below (fresh installation).
mkdir -p /PATH/TO/PRIVATE_LOCAL_STORAGE/nomnomcam/data
docker compose -f compose.production.yaml up --wait
```

Run `mkdir` as an account that gives the configured `NOMNOMCAM_UID:NOMNOMCAM_GID`
(default `1000:1000`) access to the data. Starting with v0.1.1, the app leaves
existing permissions and ownership alone. It creates fresh database and key
files private by default; keep existing data and backups on trusted, encrypted
storage and restrict host access. No key generation step is needed. The default
image is `ghcr.io/long2know/nomnomcam:latest`; set `NOMNOMCAM_PRODUCTION_IMAGE` to an
approved version or `ghcr.io/long2know/nomnomcam@sha256:<manifest digest>` to
pin it. The [production runbook](docs/operations.md#provision-the-independent-mount)
covers the private HTTPS proxy, optional GMX SMTP settings and their
visibility to Docker operators, and safe backup/restore.

The stock GHCR image (`:latest` and `v0.1.0`) is built for `/nomnomcam`.
Production maps `NOMNOMCAM_BASE_URL` to the container's `BASE_URL`, so a shared
`.env` cannot substitute another service's base path. An alternate path
requires a custom image built for that same path and a matching proxy route.
The source-build `compose.yaml` still uses `BASE_URL` at build and runtime.

## API contracts

The paths below are relative to the build base. `GET /health/live` confirms the
host is responding; `GET /health/ready` checks the migrated SQLite schema in
addition to the published asset and sample checks at bootstrap. Neither probe
depends on SMTP or inference.

- `GET /api/v1/sample` serves the bundled [rice correction fixture](contracts/examples/rice-correction.v1.json).
  `GET /api/v1/openapi.json` serves the [versioned OpenAPI document](contracts/openapi.v1.json).
  The document lists `/nomnomcam` as the default server; use the configured base
  for an alternate build.
- The signed-in diary uses `/api/v1/foods`, `/api/v1/drafts`, `/api/v1/diary`,
  and `/api/v1/meals`. Drafts do not change intake until confirmed.
- [Offline public venues](docs/public-venues.md) searches an attributed, bounded
  Washington OSM extract, separately from published restaurant nutrition.
- [Optional public food research](docs/copilot-food-research.md) retrieves
  USDA records only after reviewing a public query. A separate approval lets
  a connected Copilot model compare those names. This is not general web
  search and does not send photos or change the diary.
- Errors under `/api` are `application/problem+json` with `status`, `code`
  and `requestId`; the latter matches the response's `X-Request-ID` header.
  An unknown API route is an HTTP 404, never an HTML shell.
- `GET /api/v1/inference/availability` reports photo and chat readiness for
  the requested provider. `POST /api/v1/drafts/{draftId}/analyze` accepts a photo and
  base revision and returns a [photo proposal](contracts/schemas/photo-proposal.v1.schema.json)
  or clarification. `POST /api/v1/drafts/{draftId}/chat` accepts a revision
  and short edit request and returns an [edit proposal](contracts/schemas/edit-proposal.v1.schema.json)
  or clarification. Neither POST updates the draft. See the
  [inference contract](docs/inference-w4.md) for exact apply and error behavior.

The Core proof uses decimal portions, energy in thousandths of a kcal, and
macronutrients in milligrams. Each component is rounded to the nearest fixed
unit (ties away from zero) before summing. The food values are examples, not
dietary guidance.

## Develop and verify

Use the SDK in `global.json` (.NET 10.0.404) and Node 24.23.0. From the repo root:

```sh
dotnet restore NomNomCam.slnx --locked-mode
dotnet build NomNomCam.slnx -c Release --no-restore
dotnet test NomNomCam.slnx -c Release --no-build
(
  cd apps/client
  npm ci
  npm run typegen:check
  npm run typecheck
  BASE_URL=/nomnomcam npm run export:web
)
```

Without a Docker daemon, serve that real export with the published API locally:

```sh
dotnet publish src/NomNomCam.Api/NomNomCam.Api.csproj -c Release --no-restore -o artifacts/w0-publish /p:UseAppHost=false
mkdir -p artifacts/w0-publish/wwwroot
cp -R apps/client/dist/. artifacts/w0-publish/wwwroot/
(cd artifacts/w0-publish && BASE_URL=/nomnomcam ASPNETCORE_URLS=http://127.0.0.1:8920 dotnet NomNomCam.Api.dll)
```

Run the smoke command above in another terminal. This checks integration but
does not verify the container. Hosted PR checks include the baseline container
and a release-candidate preview in Chromium and WebKit. Neither publishes to
a registry. See the [release gates](docs/operations.md#qualification-handoff)
and [photo/chat acceptance](docs/photo-edit-w5.md#candidate-acceptance).
