# NomNomCam

NomNomCam 1A is a private manual meal diary for the web. Sign in with an email
code in **Account**, then choose **Open diary**. **Today** shows confirmed meals
and server-calculated totals in your account’s time zone. **Add Meal** accepts
manual nutrition or catalog foods and portions. Saving a draft does not log it.
**History** lets you filter confirmed meals by date, open details, save a
correction, or delete a meal after confirmation. See the
[browser identity guide](docs/identity-w1.md) and
[diary API contract](src/NomNomCam.Api/Diary/README.md).

The guest notebook works without an account or API. Its sample changes only
cooked rice from one cup to half a cup: the illustrative estimate falls by
**100 kcal, 22 g carbs, 2 g protein, and 0.2 g fat**. The sample cannot be logged
and resets on reload. The browser remains a manual notebook. The optional
[local inference API](docs/inference-w4.md) is off by default and is not required
for manual diary or readiness.

## Run the container

For the approved GHCR image, TLS proxy, private storage, and recovery
procedures, see the [production operations runbook](docs/operations.md).
The following instructions are for local development.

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

### Try signed-in 1A locally with Mailpit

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
- Errors under `/api` are `application/problem+json` with `status`, `code`
  and `requestId`; the latter matches the response's `X-Request-ID` header.
  An unknown API route is an HTTP 404, never an HTML shell.
- The [PhotoProposalV1 schema](contracts/schemas/photo-proposal.v1.schema.json) and
  [example](contracts/examples/photo-proposal.v1.json), and the
  [EditProposalV1 schema](contracts/schemas/edit-proposal.v1.schema.json) and
  [example](contracts/examples/edit-proposal.v1.json) are planned contracts only;
  there are no corresponding endpoints. The edit example targets only `rice-1`
  at illustrative base revision 7.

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
does not verify the container. The **W0 foundation** Actions workflow uses
hosted Linux Docker/Compose, Mailpit, and the pinned Chromium headless shell. It
attaches the tested `nomnomcam-w0-image.tar.gz` to successful runs for three
days; load it with `docker image load -i nomnomcam-w0-image.tar.gz`. It does
not publish to a registry.
