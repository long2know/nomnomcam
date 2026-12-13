# NomNomCam production operations

The private diary and local food catalog need no Google key. For a separate,
explicit public-name lookup in an eligible deployment, see [Optional food
research](food-research.md) for the read-only secret mount, billing, retention
and usage restrictions. Never include that credential in diary backups.

## Release and pull

Use the [GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
image `ghcr.io/long2know/nomnomcam` for Linux amd64. The sample pulls the
verified moving alias `:latest` by default. For a reproducible installation
or a schema-compatible rollback, set `NOMNOMCAM_PRODUCTION_IMAGE` in `.env`
to an immutable version or `ghcr.io/long2know/nomnomcam@sha256:<manifest digest>`
from the successful release summary. Use the manifest digest, not a local
Docker image ID. Use the Compose files from the approved release's source.

Release only after W5 and W6 are accepted and integrated. The workflow accepts
stable `vMAJOR.MINOR.PATCH` tags (first planned tag: `v0.1.0`) only at the
verified tip of `main`. GitHub reports `main` as not protected; the workflow
checks the tag, checkout, remote-tracking ref and GitHub's current `main` tip
itself. Pull requests targeting `dev` or `main` run the same image qualification
on the PR merge commit without package access or an OCI upload. The trusted tag
run builds one image, loads that OCI artifact into Docker for testing, and hands
the exact tested OCI layout to a separate publishing job.
To identify the running build, reload any page at the app's mount and read
the version and seven-character commit under **NomNomCam** in the header.
Release verification compares the running page's version and full commit
(abbreviated in the visible stamp) and the OCI labels against the authorized
tag version (or `0.0.0-preview`) and commit.
Publication uses the job's ephemeral `GITHUB_TOKEN`. It first verifies the
immutable release tag, `sha-<full commit>`, and manifest digest, then pulls
the digest with authentication and verifies the tested image ID. Only then
does it update and verify `:latest`. Package visibility is not changed.
Existing different bytes under either immutable tag block both writes.
A tag already pointing at the tested bytes is left alone.
If publication needs a retry, rerun the failed publishing job with its original
tested artifact, not a rebuild against an existing tag. Do not move release tags.
The workflow serializes its own publishes; GHCR tags are pointers, not a
registry-side lock. Do not let independent writers bypass the release workflow.

The summary distinguishes an authenticated pull from a credential-free pull.
The first GHCR publication defaults to private. If the deployment host's
anonymous pull is denied, use `docker login ghcr.io --username YOUR_GITHUB_LOGIN`
as the **same operator who will pull**. At the password prompt use a classic
PAT with only `read:packages` (and package access/SSO if required). Never use
that token for publishing or put it in Compose, source, the app's secrets,
or a backup. Use the host's normal Docker credential store.

## Provision the independent mount

Use a local rootful Linux Docker Engine with recent Compose v2+, Bash, OpenSSL,
and Python 3 for preflight. Run the host filesystem steps with an operator
account that can provision and read the private binds and can use this Docker
daemon. Use local disk with SQLite locking (encrypted at rest); **no NFS,
shared database, host networking, or second writer**. Only this NomNomCam
installation owns `${DOCKER_DATA}/nomnomcam`. The host proxy and Docker
daemon are part of the trust boundary.

Start in the release checkout. Copy the placeholder `.env.example` to `.env`,
restrict it to your operator account, and edit it locally. A Game Portal-style
`.env` uses the corresponding `NOMNOMCAM_*` names, reusing your settings only
where intended. Do not copy secrets into the tracked sample.

```bash
cp -n .env.example .env
chmod 0600 .env
# Edit .env. Set this example shell path to match DOCKER_DATA in that file:
base=/PATH/TO/PRIVATE_LOCAL_STORAGE/nomnomcam
# Fresh installation; ordinary mkdir works when the app can use the resulting directory:
mkdir -p "$base/data"
compose=(docker compose -f compose.production.yaml)
```

The stock GHCR image (`:latest` and `v0.1.0`) is built for `/nomnomcam`.
Production maps `NOMNOMCAM_BASE_URL` to the container's `BASE_URL` and ignores
an unprefixed `.env` setting for a different service. The runtime setting does
not rewrite the image's exported assets. For an alternate mount, use a custom
image built for the same path, select its approved full digest, and configure
the TLS proxy for that exact mount. `compose.yaml` passes
`BASE_URL` at build and runtime for a local source build, for example
`BASE_URL=/preview/diary docker compose --env-file .env.example up --build --wait`.
The app refuses to start if the runtime path and image export disagree.

The single writable bind is `$base/data`. Docker will not create its source.
Starting with v0.1.1, existing storage and rsync copies do not need a specific
mode or owner. The non-root app (`NOMNOMCAM_UID:NOMNOMCAM_GID`, default
`1000:1000`) must be able to traverse and write the data and keyring directories,
read the matching keys, and use the database and SQLite sidecars. Preflight
checks the bind and file types; the app exercises access as its container user.
If access fails, grant it to that identity on the host instead of running the
app as root. The app does not change modes or ownership on existing storage.

No separate key generation or mount is needed. On a fresh install, the app
creates the database, keyring and lookup files privately on Unix filesystems
that honor creation permissions. SQLite derives new WAL and SHM permissions
from the database, including on restores. Keep `/data/keys` and
`/data/identity.lookup.v1` with the database.
Do not delete or regenerate them during upgrades or restores. Existing modes
and ACLs are the operator's responsibility: the diary database and Data
Protection XML keys are not encrypted by the app. Restrict host access to all
copies, including rsync destinations, and use encrypted storage and backups.
An existing database created with the legacy explicit key must keep that
key and configuration; starting it with the fresh-install defaults is not
a key migration.

Accounts and SMTP both default off. For GMX, enable
`NOMNOMCAM_ACCOUNTS_ENABLED` and `NOMNOMCAM_SMTP_ENABLED`, use
`mail.gmx.com:587` with `starttls`, and supply your full mailbox as username
and allowed From, with the appropriate SMTP password. For an authenticated
relay, use its equivalent TLS settings. `tls` selects implicit TLS when the
relay requires it. A relay that does not require credentials can leave both
username and password empty. For the SMTP settings, explicitly set canonical
`NomNomCam__Smtp__*` values (including empty values) take priority over the
corresponding `NOMNOMCAM_SMTP_*` aliases.

With the standard profile, the SMTP password is passed in the container
environment. Operators with Docker access can see it via `docker inspect`;
rendered Compose config can also contain it. Do not print or share either.
Use Docker only on a trusted host and keep `.env` private. For operators who
prefer a file, append `-f deploy/compose.production.smtp.yaml` to the `compose`
array and provision `$base/secrets/smtp.password` as `0400` or `0600` owned
by the configured UID/GID. This optional read-only bind sets
`NomNomCam__Smtp__PasswordFile` and clears the environment password.
Recover/rotate SMTP credentials separately; never include them in data backups.

Core health does not depend on relay delivery or model services; verify
real mail separately. No `AllowLoopbackHttp`, development Mailpit overlay,
provider host, or model port belongs in the base production mount.
Use the independent manual deployment unless deliberately qualifying one
of the [optional local inference overlays](#optional-local-inference).

### Upgrade an existing 1A-only named volume

The production file still requires the separate bind above. If upgrading an
existing **1A NomNomCam** `nomnomcam-data` named volume for development,
stop every writer and take a cold, encrypted copy of the complete legacy
volume and its matching identity key before changing permissions or running
migrations. This is a rollback copy for compatible 1A code, not a qualified
production restore. On the local Docker host, an authorized operator can
locate and check the volume before starting the new image:

```bash
set -euo pipefail
legacy_data="$(docker volume inspect --format '{{if and (eq .Driver "local") (not .Options)}}{{.Mountpoint}}{{end}}' nomnomcam-data)"
[[ "$legacy_data" == /* && -f "$legacy_data/nomnomcam.db" && ! -L "$legacy_data/nomnomcam.db" &&
   ! -L "$legacy_data" && ! -L "$legacy_data/keys" ]]
```

Keep any existing keyring, database and identity key. Verify existing files
are accessible to the configured app user (`1654` in the stock development
image). If that identity cannot use the volume, fix access on the host; no
recursive ownership or mode changes are needed.

## TLS proxy and startup

[Example Nginx server](../deploy/nomnomcam.nginx.conf.example) assumes HTTPS
terminates on this host and proxies to `127.0.0.1:8920`. Replace the placeholder
hostname, strict host allowlist, and certificate paths, and use the listener
port from `NOMNOMCAM_HOST_PORT` (default `8920`) in both `proxy_pass` lines.
Do not expose port `8080` or the loopback published port at the firewall, via
IPv6, or via a second proxy route. No additional Compose network or DevBox
host networking is required. If the host's TLS proxy is
shared, apply these route and header rules only for the approved host and
mount. Use recent Docker (28+ for loopback publish isolation).

- For the stock image, match exactly `/nomnomcam` and `/nomnomcam/…`, not
  adjacent prefixes. Preserve the URI and query as received, with `/nomnomcam`
  **once**. Never rewrite a
  missing asset or API response into the SPA. The app handles refreshes of
  known routes and distinguishes asset 404s from API problem responses.
- The example applies a `10248k` body limit (10 MiB image plus 8 KiB multipart
  framing) and a `130s` upstream read timeout only to plate analysis and
  optional-photo confirmation (`/nomnomcam/api/v1/drafts/<id>/analyze` and
  `/nomnomcam/api/v1/drafts/<id>/confirm`), menu and recipe photo reading
  (`/nomnomcam/api/v1/inference/menu-photo` and
  `/nomnomcam/api/v1/inference/recipe-photo`), private photo matching
  (`/nomnomcam/api/v1/meals/photo-matches`), and
  the owner-only meal photo route (`/nomnomcam/api/v1/meals/<id>/photo`).
  Only `/nomnomcam/api/v1/drafts/<id>/review-comparison` uses `10760k`, to
  allow two signed JSON fields of up to 256 KiB apiece with the same image,
  framing and timeout limits.
  The exact text-only `POST /nomnomcam/api/v1/drafts/<id>/meal-chat` gets a
  `256k` body ceiling and `130s` read timeout for an initial multi-food description.
  The API enforces 8 KiB without a signed source, 256 KiB with one, and total
  budgets of 120s initial / 45s conversation. Legacy `/chat` is unchanged.
  The app still enforces JSON and image body limits, the 120-second inference
  budget, and a 30-second upload and sanitation budget on kept and matching photos.
  Leave other routes and limits unchanged and match the same paths if using
  an alternate mount. Keep upload bodies out of proxy logs and captures.
- Reject unapproved `Host` at the proxy, then pass the original allowlisted
  `Host` (including port if applicable) and the original `Origin` unchanged.
  Do not rewrite `Origin` to match `Host`. Strip incoming forwarding headers.
- `NomNomCam__BehindHttpsProxy=true` treats the exclusively private upstream
  from the TLS terminator as HTTPS; it does not read client forwarding headers.
  Keep the app listener reachable only by the trusted local proxy/host and do
  not expose the upstream as an HTTP site or connect unrelated services to it.
  Host processes or containers that can reach the upstream are in this trust
  boundary. Do not combine this mode with explicit trusted-proxy settings.

Start the app once the private bind and TLS proxy are ready:

```bash
docker compose -f compose.production.yaml up --wait
```

The optional preflight `docker compose -f compose.production.yaml config --no-path-resolution --format json | python3 tools/check-production-config.py`
checks the selected image name, proxy settings, SMTP configuration and private
bind without contacting the daemon or relay. Pipe the render directly rather
than displaying credentials. It does not decide which version was approved.
Verify both core health routes also pass through HTTPS. Reload a known
deep link, check sign-in availability and delivery, confirm cookies are
`Secure`, `HttpOnly`, and scoped under `/nomnomcam/api`, and verify auth
responses aren't cached. Do not log request bodies, raw cookies, or mail codes.
Leave inference off for the independent core check.

## Optional local inference

With only `compose.production.yaml`, model inference is off. Manual logging
and explicitly kept meal photos still work.
Choose **one** overlay: reuse an approved installed
[DevBox model by its private Docker alias](#existing-devbox-daemon-on-a-named-private-bridge)
if available, or [run dedicated local Ollama](#dedicated-pinned-ollama) with
its own model volume. Both extend the production `compose` array and keep
the approved GHCR app digest, private bind, and default network. Neither
builds the app, publishes a model port, or enables cloud inference or automatic
model downloads. Both keep local AI off by default.

With either overlay, an unset or empty `NOMNOMCAM_OLLAMA_MODEL` selects
**`qwen3.5:latest`**. This is the only accepted `:latest` tag. It uses the
locally installed alias, which changes only when the operator updates it on
that daemon, not when a registry changes. An explicit setting takes precedence:
use an exact installed tag such as `qwen3.5:9b-q4_K_M`. There is no fallback.
Older or custom overlays can select a different tag; v0.11.0 requires a
non-`:latest` tag. This default does not change a running app or daemon.

Leave `NOMNOMCAM_OLLAMA_DIGEST` unset or empty for tag-only use. To pin the
model revision, set it to `sha256:<64 hex digits>` from the installed manifest.
With a pin, a missing or different installed digest keeps the affected routes
unavailable. The model pin is separate from the approved GHCR app image digest.

Before enabling with `NOMNOMCAM_LOCAL_AI_ENABLED=true`,
run the [known-image smoke](inference-w4.md#known-image-smoke) on a disposable install
of the same app digest and approved model settings. Use a separate data
root, loopback port and test inbox. Run the enabled `up` command below only
with that test project's Compose array while qualifying. Check both route
statuses, a synthetic photo, a single-row chat correction, and no unconfirmed
writes. Stop the test install before enabling the serving app.
Do not use the holdout or any real account or photo for this smoke. If it
fails, leave the serving app disabled. Use the narrow
[TLS proxy photo limits](#tls-proxy-and-startup) above for either overlay.

<a id="azure-openai-for-text-chat"></a>

### Azure OpenAI for meal photos and chat

Both Compose files pass these optional settings to ASP.NET under `NomNomCam:Azure`.
There is no enable switch. Leave the Azure settings empty to disable Azure without changing
Ollama, Copilot, or the diary. Supplying a key, deployment and origin makes the
deployment available to **every signed-in account**, including future signups.
The notebook operator pays Azure for any usage; a GitHub login or plan is not needed.

| Compose setting | Value |
|---|---|
| `NOMNOMCAM_AZURE_OPENAI_API_KEY` | Operator’s private Azure resource API key. Never enter it in the browser or share rendered Compose output. |
| `NOMNOMCAM_AZURE_OPENAI_DEPLOYMENT` | Exact deployment name, not necessarily the underlying model name. |
| `NOMNOMCAM_AZURE_OPENAI_ENDPOINT` | HTTPS resource origin only. Use one resource DNS label on `openai.azure.com`, `cognitiveservices.azure.com` or `services.ai.azure.com` (Foundry), e.g. `https://fixture-foundry.services.ai.azure.com`. A trailing `/` is fine; no port, credentials, path, query or fragment. |
| `NOMNOMCAM_AZURE_RESOURCE_NAME` | Alternative when endpoint is empty: a single DNS label used to form `https://<resource>.openai.azure.com`. An explicit endpoint takes precedence; an invalid one is never replaced. |
| `NOMNOMCAM_AZURE_OPENAI_API_VERSION` | `v1`, `YYYY-MM-DD` or `YYYY-MM-DD-preview`. Defaults to `v1` on OpenAI and Foundry origins, `2025-01-01-preview` on Cognitive Services origins. Validated in every mode. |
| `NOMNOMCAM_AZURE_OPENAI_API_MODE` | Optional. Empty or `auto` selects by deployment name. To override that choice for an alias, set `responses` or `chat-completions` to match the deployment’s supported API. Other values disable Azure with a configuration error. Applies to photos and text. |

With `auto`, GPT-6 and GPT-5.6 family deployment names use Responses; other names
use Chat Completions. For example, `gpt-6.2-sol` on a Foundry origin uses
`POST /openai/v1/responses` even with `2025-01-01-preview`. Explicit `responses`
uses that same route for any deployment, with `store: false` and no version query.
With Chat Completions, `v1` uses `/openai/v1/chat/completions`; a dated version uses
`/openai/deployments/{deployment}/chat/completions?api-version={version}`.
The model field is always the exact deployment name. Errors do not trigger a retry
with another protocol or provider.

Protect the operator’s environment file and container inspection access. Recreate
the app container with your usual Compose files after changing or rotating settings;
restarting an existing container does not update its environment. In the signed-in
editor, open **Add Meal → Meal photo → Photo model → Azure OpenAI**. Checking configuration shows only the
deployment or setup guidance, not the key or origin, and does not call Azure.
Photo analysis requires an image-capable deployment; its name alone doesn’t establish support.
Approve **Analyze photo → Send once to Azure OpenAI** to send one sanitized JPEG, not the original file,
metadata, capture location, or diary history. The same choice is available for a second estimate
and an optional advisory; the latter also sends differing food names, portions and inclusion, not proposal proofs.
Each Azure step needs its own approval. Rejection does not trigger a retry as text or with another provider.

New meals start local. On the same meal, Chat follows the verified deployment of the working or applied
photo estimate unless you explicitly choose a **Chat model**. If the deployment no longer matches,
choose again. Photo approval does not authorize Chat. For an approved Chat turn, Microsoft processes
the current typed message (including any place you type) and the relevant food handles, labels or
selected edit fields, not the photo, GPS, saved history or transcript. No tools, browsing, conversation
store, automatic retry or fallback. Azure service processing and retention policies
still apply. Results pass the same server validators as local proposals:
only a separately reviewed **Apply** updates the
draft, and **Log meal** is separate. Azure is not used for menu/recipe intake, barcodes or research.

### GitHub Copilot is a separate opt-in

Set `NomNomCam__Copilot__Enabled` and `NomNomCam__Copilot__ClientId` only for
**My Copilot**. To fund a private operator seat or an organization installation,
use exactly one [Notebook Copilot overlay](github-copilot-connection.md).
Allowlisting is the default. The separate organization-wide overlay lets every
verified account, including future public signups, spend that organization's credits.
Leave `NomNomCam__AI__CloudAllowed=false`. The app takes no credential
from the browser, Copilot CLI, ambient token environment or a custom endpoint. Do not mount a development home,
credential store, or workspace into the app container.
Leave `/nomnomcam-copilot-workspace`, `/nomnomcam-copilot-session`,
`/.git`, and the `copilot-empty-home` directory beside the app absent.
The SDK can probe for policy files, but will not be started if these
reserved paths exist. If running outside the image, set
`COPILOT_TELEMETRY_DISABLED=true` before starting the process.

The locked `Microsoft.Copilot.SDK` 2.0.9 acquires checksum-verified Copilot
runtime 1.0.122 for the build architecture. Linux x64 and arm64 images
retain their native FFI library and supplied `Unicode.LICENSE.txt` notice,
along with separate managed SDK MIT and native runtime license files in
`/app/Licenses`. The native library is distributed unmodified with the app;
the interactive CLI wrappers are not included. The image build runs
`dotnet NomNomCam.Api.dll --copilot-runtime-probe` as the non-root app user
at build time. That probe starts the library without any account
configuration; it does not verify GitHub connectivity, subscription,
specific model availability or inference quality.

### Dedicated pinned Ollama

Layer [compose.ollama.yaml](../compose.ollama.yaml) over production, not over
the source-building development Compose. Its daemon has a pinned image,
an internal-only inference bridge, and a separate model volume. Seed the
exact tag from the rendered configuration, including any operator override:

```bash
export NOMNOMCAM_LOCAL_AI_ENABLED=false
dedicated=("${compose[@]}" -f compose.ollama.yaml --profile local-ai)
"${dedicated[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
"${dedicated[@]}" pull ollama
"${dedicated[@]}" stop ollama
"${dedicated[@]}" create --no-build --pull never ollama
ollama_image="$("${dedicated[@]}" config --format json |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["ollama"]["image"])')"
model="$("${dedicated[@]}" config --format json |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["nomnomcam"]["environment"]["NomNomCam__AI__Profiles__local__Model"])')"
docker run --rm --pull never \
  -e OLLAMA_HOST=127.0.0.1:11434 -e OLLAMA_NO_CLOUD=1 \
  --mount type=volume,source=nomnomcam-ollama-models,target=/root/.ollama \
  --entrypoint /bin/sh "$ollama_image" \
  -ec 'ollama serve & server=$!; trap "kill $server" EXIT
       for try in 1 2 3 4 5; do ollama list >/dev/null 2>&1 && break; sleep 1; done
       ollama pull "$1"
       ollama show "$1"' -- "$model"
```

Only the one-off installer needs registry egress. It binds its own loopback
and publishes nothing. Keep the dedicated daemon stopped while seeding so
there is one writer to the model volume. If qualifying this model in a
separate project on the same host, do not run two daemons against the same
model volume. Record the full installed model digest during the synthetic
smoke even without a pin (use `/api/tags`, not the abbreviated `ollama list`
ID). Once the known-image check passes and the approved app image has been
pulled by digest, enable:

```bash
NOMNOMCAM_LOCAL_AI_ENABLED=true "${dedicated[@]}" up --no-build --pull never --wait --wait-timeout 90
```

### Existing DevBox daemon on a named private bridge

Use the [DevBox overlay](../deploy/compose.production.devbox-ollama.yaml)
**instead** of the dedicated profile. The desktop's loopback relay is not
the Ollama daemon or a reachable app endpoint. Inside the app, the endpoint
is `http://desktop-ollama:11434`, where `desktop-ollama` is the network
alias of the **actual daemon container** on the explicitly named bridge.
Both containers must be on the same Docker Engine. Do not use loopback,
host networking, the desktop relay, or a host-published `11434`.

Choose the private bridge by name, and verify that it is an internal bridge
with no unrelated members. Do not change either container's original
networks. Attach only the actual daemon and one NomNomCam app at a time,
including during qualification. Require the existing daemon to listen on the
bridge with `OLLAMA_NO_CLOUD=1`, no payload logging, no host port mapping
for `11434`, and the approved local model already installed. No relay or
daemon settings changes are part of this example.

```bash
export DEVBOX_OLLAMA_BRIDGE='REPLACE_WITH_APPROVED_PRIVATE_BRIDGE_NAME'
export DEVBOX_OLLAMA_CONTAINER='REPLACE_WITH_ACTUAL_DAEMON_CONTAINER'
export NOMNOMCAM_LOCAL_AI_ENABLED=false
# For a deliberately new bridge only:
# docker network create --driver bridge --internal "$DEVBOX_OLLAMA_BRIDGE"
docker network inspect --format '{{.Name}} driver={{.Driver}} internal={{.Internal}} {{range .Containers}}{{println .Name}}{{end}}' "$DEVBOX_OLLAMA_BRIDGE"
# If not already attached with this alias, attach the actual daemon once:
docker network connect --alias desktop-ollama "$DEVBOX_OLLAMA_BRIDGE" "$DEVBOX_OLLAMA_CONTAINER"
shared=("${compose[@]}" -f deploy/compose.production.devbox-ollama.yaml)
"${shared[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
model="$("${shared[@]}" config --format json |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["services"]["nomnomcam"]["environment"]["NomNomCam__AI__Profiles__local__Model"])')"
docker exec "$DEVBOX_OLLAMA_CONTAINER" ollama show "$model"
```

Compose adds the app to the external bridge while keeping its `default`
network for the proxy and relay. It neither creates the bridge nor manages
or pulls the daemon. If the daemon is already attached, verify its alias
instead of reconnecting other networks. Record the actual full model digest
and finish the disposable known-image check before enabling the serving app:

```bash
NOMNOMCAM_LOCAL_AI_ENABLED=true "${shared[@]}" up --no-build --pull never --wait --wait-timeout 90
```

For either option, confirm both route statuses after deployment. To return to
manual-only mode, start `nomnomcam` with the original `compose` array (no AI
overlay), and stop the optional dedicated daemon if you started it. Leave the
existing DevBox daemon, its networks, and the desktop relay alone.

## Optional GitHub Copilot connection

Both sources are off by default. See [Copilot connections](github-copilot-connection.md)
for the distinct payers, secret mounts, outbound endpoints, rotation and recovery. This does
not change email sign-in or the existing local Ollama profile.

## Cold backup, deletion ledger, and restore

Use Bash, SQLite CLI, GNU tar, and `age` for these Linux examples. Use a
dedicated encrypted backup destination, plus a vault-held installation-specific
`age` passphrase and an opaque `INSTANCE_ID` recorded in the recovery catalog
(not an account ID). Keep backups encrypted and out of logs and CI artifacts.
Expire and remove snapshots, copies and old volumes under a **30-day maximum**
retention, including offsite copies. Maintain a separate, access-controlled
catalog of their source installation and capture times. A backup includes the
SQLite DB and any WAL/sidecars, any application files in `/data`, the matching
Data Protection `/data/keys`, and the matching `/data/identity.lookup.v1`.
Keep the protected lookup file with its keyring. A cold rsync copy must
include the same complete set and be stored and transferred privately.
Verify that restored files are accessible to the app without exposing them
to other host users. Store the manifest digest, original app UID/GID,
version, source revision, and applied identity/diary migration IDs with it.
Do not include the SMTP password or registry credentials.

Explicitly kept meal photos are sanitized JPEGs inside the same SQLite DB
(at most 2 MiB each), not files served by the proxy. When the local matcher
is available, a kept photo also receives a private versioned feature vector.
Query photos and query features are never saved. The app does not encrypt
the DB; protect the DB, WAL and backups with encrypted storage and restricted
access. Removing a photo, meal or account deletes the live photo and its
features, not bytes in past backups, sidecars or forensic copies. Offline
account-deletion replay cascades to that account's kept photos and features
on the staged copy. The ledger does not track individual meal or photo
removals for active accounts; an older restore can contain them. Apply known
individual removals before exposing a staged restore, and expire past copies
under the same backup policy.

The [local photo repeat matcher](photo-matching.md) needs no Ollama or GPU and
does not affect readiness. To disable it or change its CPU budget, set
`NomNomCam__PhotoMatch__Enabled`, `NomNomCam__PhotoMatch__CpuThreads` or
`NomNomCam__PhotoMatch__TimeoutSeconds` in the app process environment and restart.

### Snapshot before a migration

The `PartialMealNutrition` diary migration preserves existing complete meals
and lets incomplete totals be null. Older images cannot read those totals.
Do not roll an image back against this data; keep a pre-upgrade snapshot and
use the staged restore and deletion-replay procedure below if needed.

Remove the source from ingress and freeze writes before stopping the app; do
not let a second container, job or SQLite tool write to the source during
backup. Wait for `stop` to complete. Never tar/copy a live SQLite database.
If online backup is necessary, use SQLite's online backup API (or `.backup`),
and coordinate the DB snapshot with key and other file snapshots; copying
the primary `.db` from a running WAL database is not an online backup.

Set `BACKUP_DIRECTORY` to the private encrypted backup location and
`INSTANCE_ID` to the recorded value. This inspects a private, disposable copy
of SQLite so host SQLite cannot create sidecars as the wrong user on the bind.
Keep the snapshot stopped until the archive and deletion export both succeed:

```bash
set -euo pipefail
container="$("${compose[@]}" ps -q nomnomcam)"
owner="$(docker inspect --format '{{.Config.User}}' "$container")"
[[ "$owner" =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]
image_id="$(docker inspect --format '{{.Image}}' "$container")"
image="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image_id" |
  grep -m1 -E '^ghcr\.io/long2know/nomnomcam@sha256:[0-9a-f]{64}$')"
export NOMNOMCAM_PRODUCTION_IMAGE="$image" NOMNOMCAM_PULL_POLICY=never
"${compose[@]}" stop -t 30 nomnomcam
for dir in "$base/data" "$base/data/keys"; do
  [[ -d "$dir" && ! -L "$dir" && -r "$dir" && -x "$dir" ]]
done
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
snapshot="$BACKUP_DIRECTORY/$INSTANCE_ID-$stamp.tar.age"
(
  umask 077
  work="$BACKUP_DIRECTORY/.inspect-$INSTANCE_ID-$stamp"
  mkdir "$work"
  trap 'rm -rf -- "$work"' EXIT
  cp -- "$base/data/nomnomcam.db" "$work/"
  if [[ -f "$base/data/nomnomcam.db-wal" ]]; then
    cp -- "$base/data/nomnomcam.db-wal" "$work/"
  fi
  db="$work/nomnomcam.db"
  test "$(sqlite3 -batch -readonly "$db" 'PRAGMA integrity_check;')" = ok
  {
    printf 'installation=%s\ncapturedUtc=%s\nimage=%s\nowner=%s\n' "$INSTANCE_ID" "$(date -u +%FT%TZ)" "$image" "$owner"
    docker image inspect --format 'version={{index .Config.Labels "org.opencontainers.image.version"}}' "$image"
    docker image inspect --format 'revision={{index .Config.Labels "org.opencontainers.image.revision"}}' "$image"
    sqlite3 -batch -readonly "$db" "SELECT 'identityMigration=' || MigrationId FROM __identity_migrations ORDER BY MigrationId;"
    sqlite3 -batch -readonly "$db" "SELECT 'diaryMigration=' || MigrationId FROM __diary_migrations ORDER BY MigrationId;"
  } > "$work/backup-info"
  tar -cf - -C "$work" backup-info -C "$base" data |
    age -p -o "$snapshot.partial"
  mv -- "$snapshot.partial" "$snapshot"
)
```

Hold the **newest complete source deletion ledger** separately from the
snapshot. Export first from the current source, not from the old snapshot,
when writes are frozen and the serving process is stopped:

```bash
ledger="$BACKUP_DIRECTORY/$INSTANCE_ID-deletions-$(date -u +%Y%m%dT%H%M%SZ).json.age"
(
  umask 077
  "${compose[@]}" run --rm --no-deps -T --pull never nomnomcam --export-deletions |
    age -p -o "$ledger.partial"
  mv -- "$ledger.partial" "$ledger"
)
```

This calls `dotnet NomNomCam.Api.dll --export-deletions` in the same image;
stdout is a versioned JSON ledger of opaque account IDs and timestamps. Do
not display, hand-edit, merge by hand, or attach it to tickets. Export again
under the final write freeze **before** switching to any older snapshot:
an earlier export can miss later deletions. The format is bounded to 31 days
of deletions, 10,000 rows, and 1 MiB. Replay requires an export no more than
24 hours old. A snapshot from before deletion logging is only usable if the
complete deletion history since that snapshot can be proven; an export
cannot recover deletions that were never logged. An encrypted offsite ledger
is useful only if it can be authenticated and shown to cover the complete
source through its final writes. If the source is lost and completeness,
provenance, or freshness cannot be established, **do not reopen from that
old snapshot**. Discard failed `.partial` files; they are not backups.

### Restore to a new bind, not in place

1. Keep ingress closed and the source stopped. Record the frozen source's
   latest deletion ledger as above and keep the original bind intact for
   recovery. Choose an approved *compatible* image that supports offline
   replay and the snapshot's schema. Never run old code over the only copy
   of a database migrated beyond its supported schema. To roll back across
   an incompatible migration, restore a verified pre-migration snapshot
   into a fresh bind and replay newer deletions with a compatible image.
2. Decrypt the trusted archive into a **new empty and private** local root.
   This example preserves numeric ownership and modes from the archive;
   they are not required to match the original if the restored bind is still
   private and accessible to the app's non-root identity. Preflight checks
   the mounted paths and file types before replay:

   ```bash
   restore_root=/PATH/TO/NEW_EMPTY_PRIVATE_ROOT
   mkdir -m 0700 "$restore_root/nomnomcam"
   age -d "$snapshot" | tar -xpf - --numeric-owner --same-owner -C "$restore_root/nomnomcam"
   info="$restore_root/nomnomcam/backup-info"
   grep -Fx -- "installation=$INSTANCE_ID" "$info"
   captured="$(sed -n 's/^capturedUtc=//p' "$info")"
   [[ "$captured" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
   captured_seconds="$(date -u -d "$captured" +%s)"
   now="$(date -u +%s)"
   ((captured_seconds <= now && now - captured_seconds <= 30 * 24 * 60 * 60))
   owner="$(sed -n 's/^owner=//p' "$info")"
   [[ "$owner" =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]
   ```

   Check the authenticated metadata's image/version/revision and migration
   IDs against the approved release and recovery catalog. Check the ledger's
   installation, final write cutoff and freshness as well. Bare SQLite and
   the replay tool cannot prove backup origin, time or ledger completeness.
   Do not proceed on any uncertainty or mismatch. Keep staged/failed
   restorations private; do not reuse a partial extraction or replay.
3. Keep the same protected lookup key and DP keys. Set `DOCKER_DATA` to the
   new root and pin `NOMNOMCAM_PRODUCTION_IMAGE` to the chosen compatible
   manifest digest. Keep SMTP settings separate. If using the optional
   password-file overlay, provision its file under the **new** root before
   preflight. Replay with **no app or traffic running**:

   ```bash
   export DOCKER_DATA="$restore_root"
   export NOMNOMCAM_UID="${owner%%:*}" NOMNOMCAM_GID="${owner#*:}"
   export NOMNOMCAM_PRODUCTION_IMAGE='ghcr.io/long2know/nomnomcam@sha256:REPLACE_WITH_APPROVED_COMPATIBLE_DIGEST'
   "${compose[@]}" config --no-path-resolution --format json | python3 tools/check-production-config.py
   "${compose[@]}" pull
   age -d "$ledger" |
     "${compose[@]}" run --rm --no-deps -T --pull never nomnomcam --reapply-deletions
   ```

   This feeds the JSON to `dotnet NomNomCam.Api.dll --reapply-deletions` on
   stdin. Do not start on decryption, replay, or schema failure. The ledger
   prevents deleted **accounts** from returning; it does not replay newer
   meal edits or other subsequent writes. Replay discards all restored GitHub
   connections and pending approvals, including those for surviving accounts,
   so a snapshot cannot undo a local disconnect. Users can reconnect afterward.
4. With the bind still offline, discard restored login sessions and in-flight
   codes so already signed-out sessions cannot come back with the snapshot.
   On the supported identity schema, run this only on the fresh restore. Use
   the configured app user when it has access to the host path so any SQLite
   sidecars it creates will also be accessible when the app restarts:

   ```bash
   db="$DOCKER_DATA/nomnomcam/data/nomnomcam.db"
   sqlite3 -batch -bail "$db" \
     'PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; DELETE FROM auth_sessions; DELETE FROM auth_challenges; COMMIT;'
   test "$(sqlite3 -batch -readonly "$db" 'PRAGMA integrity_check;')" = ok
   test -z "$(sqlite3 -batch -readonly "$db" 'PRAGMA foreign_key_check;')"
   ```

5. Start with `up --no-build --pull never --wait` against the fresh bind.
   Before restoring public access, try real test mail/login over the TLS
   proxy and open a known pre-backup confirmed meal. Verify owner isolation,
   expected totals, direct refresh, and that a deleted account has no old
   session or diary (new independent sign-in is a new account). Restart and
   recheck durability. Do not point two app processes at the same bind or
   route traffic to an unverified restore.

## Qualification handoff

The PR preview and tag workflow deliberately fail if either required hook,
`tools/w5-release-gate.sh` or `tools/w6-production-gate.sh`, is missing. Both
run after the .NET/TypeScript checks and W0/W1/W3 guest, SMTP and private browser
tests against the loaded candidate. Neither hook may silently skip a required
gate. Both get `W6_CANDIDATE_IMAGE`, `W6_CANDIDATE_ID`,
`W6_MANIFEST_DIGEST`, `W6_BROWSERS=chromium,webkit`,
`PLAYWRIGHT_BROWSERS_PATH`, and a fresh `W6_WORK_ROOT` inside the runner
workspace. Use disposable files/mail, check running container image IDs,
do not rebuild, and clean up even on failure.

Before W5, release qualification copies only `/app/wwwroot` from the verified
candidate container into a fresh client `dist`. It runs the signed Azure meal-photo
fixture on Chromium and WebKit using the already-built Release test assembly and
a disposable loopback notebook with fake providers. Each browser must report the
named test as passed; neither a skipped test nor a missing result qualifies.
This tests the connector, not a live deployment’s image capability or accuracy.

- **W5 / photo and edit acceptance:** `tools/w5-release-gate.sh` uses the
  loaded candidate and an isolated fake provider to exercise photo proposals,
  chat corrections, explicit confirmation, offline inference and manual
  fallback in Chromium and WebKit. Its kept-photo cases exercise a retry
  after a lost response and owner-only view, replacement and removal with
  synthetic accounts. Model-selection cases use synthetic same-origin browser
  fixtures to check consent and signed review selection, not GitHub authorization.
  The release preview uses this exact-image gate, not the standalone W5 PR
  smoke mode. Failure output identifies declared scenarios that failed or
  were missing. The floating-chat case can also report its last fixed
  checkpoint. Private TAP, exception details, and unknown names are not
  printed or retained by the gate.
- **W6 / Proof:** `tools/w6-production-gate.sh` renders the production Compose
  plans with the candidate manifest and synthetic mounts; it also renders the
  optional Ollama overlay when present without starting it. Its test-only
  Compose override runs the exact loaded image ID with `pull_policy: never`,
  separate synthetic `1000:1000` binds and loopback-published test endpoints.
  It verifies that the app leaves a fresh `0755` bind alone, creates private
  SQLite and key files, and preserves different modes on a restored copy.
  It exercises the private HTTPS upstream and authenticated STARTTLS to a
  disposable Mailpit using synthetic `.env` settings and an app-only trust
  anchor for that SMTP fixture. Chromium and WebKit run the guest and private
  diary tests against `/nomnomcam` with verification on and a separate HTTPS
  CA scoped to the test process tree. The gate reports allowlisted failure
  phases and SMTP warning categories, not raw logs. WebKit on the hosted
  Linux runner is not a substitute for real Safari or Android device checks.
  A separate two-account test checks real mail, secure cookies, manual diary
  persistence across restart, and a cold restore preserving the generated
  lookup key and keyring on a fresh bind. It replays
  a fresh post-snapshot deletion offline, clears backed-up sessions/challenges,
  and checks that fresh login sees the surviving meal but not the deleted
  account's history. Test data, logs, certificate keys and ledgers are cleaned
  up and never uploaded. The tag job checks the exact tested manifest again
  before publication.
- **W6 offline inference:** On a separate copy of the stopped synthetic bind,
  the release gate runs the production candidate with `network_mode: none`.
  A test client and the W5 local-model fixture share only its loopback; the app
  has neither host credentials nor a mounted home. Using a real W6 sign-in,
  the gate checks default local photo and chat proposals, then explicit Copilot
  selection with no login (`401 authentication_required`), with the connector
  off (`503 copilot_unavailable`), and enabled but not connected
  (`409 copilot_not_connected`). A
  successful hosted response **or any local-model request** on those rejected
  paths fails qualification. CI does not initiate a device flow or test a
  GitHub entitlement. A third, separate status-only scenario layers the real
  `deploy/compose.copilot-owner.yaml` onto the same egress-isolated candidate.
  Only this scenario permits one extra read-only file bind: a fresh 0400,
  deliberately invalid credential sentinel outside `/data`. The verified
  snapshot's allowlisted owner must see Notebook Copilot available with
  `operator_personal` billing and My Copilot disabled. The second signed-in
  account and guest get no access. No allowed model catalog or inference is
  requested. Neither the fixture identities nor cookies appear in gate output.
  Production preflight also checks the explicit global organization overlay
  and its 0400 key bind with a non-key sentinel; it never starts a container
  with that sentinel or mints a GitHub token.
- **Offline Copilot runtime gate:** W0 and both release paths also invoke
  `tools/w6/copilot-runtime-probe.sh` with the loaded image ID. It runs the
  candidate's own `--copilot-runtime-probe` as UID/GID 1000 with
  `--network none`, no binds, and a disposable empty home. Missing or unloadable native
  assets, a timeout, or the wrong reported runtime version block the candidate.

**Optional entitlement check (operator only; never CI):** For an approved
candidate, use a separate disposable install, synthetic mailbox and dedicated
GitHub test account with an eligible plan and permission to incur usage.
Follow the [connection setup](github-copilot-connection.md), list models and
select a supported model for one explicitly approved synthetic photo and edit.
Verify both return reviewable, unlogged proposals. Disconnect, confirm a new
Copilot request is refused, revoke the test authorization upstream and discard
the test install. Record only the candidate digest and outcomes, not account
identifiers, codes, photos, messages or model replies. Without an authorized
test entitlement, leave this check **not run**, not passed.

For kept-photo deployment, run W5 on the exact candidate and verify the W6
TLS mount forwards multipart confirmation, photo matching, and photo `PUT` without the old
JSON-only body limit, plus owner-only `GET` and `DELETE` with `private,
no-store`. Use the deployment's real prefix and synthetic data; do not make
a public or cacheable media location for diary photos.

Daemon-free deployment checks: `python3 -B tools/test_release_operations.py`.
These render the actual relay, authenticated, and optional local model Compose
plans with synthetic bind files and simulated POSIX ownership/modes. They
also check the test-only overlay, run the proxy over loopback TLS (Node and
OpenSSL required), and exercise ledger freshness and publication guards.
They do not replace a hosted gate, actual authenticated/public pull checks,
or an app restore drill.
