# Choose who pays for GitHub Copilot

NomNomCam still signs people in with email codes. Local Ollama is the default.
Configuring a connection **does not select a model or send diary inputs**. For
hosted work, choose a source, check its models, and approve the exact model and
disclosure for that action. Missing credentials, unsupported models, and
unverifiable managed policy stop the request; they never change its payer.

| Choice | Who can use it? | Whose GitHub usage? |
|---|---|---|
| **My Copilot** | The verified account that completed device approval, on any of its signed-in devices | That user's GitHub entitlement |
| **Notebook Copilot: operator personal** | Exactly one explicitly configured verified NomNomCam account | The operator's dedicated personal credential |
| **Notebook Copilot: organization** | Allowlisted verified accounts by default; optionally **every verified signed-in account** | The organization owning the GitHub App installation |

Both sources are off by default. Enable either, both, or neither. Knowing an
account ID, holding a draft, or having a CSRF token never grants spending
authority. A new signup receives no notebook funding unless the operator
explicitly funds every verified account. Turning off My Copilot does not
disable a configured notebook source.

## Set up Notebook Copilot

1. Sign in to this instance. In that signed-in browser, visit
   `/nomnomcam/api/v1/account/copilot` (adjust the base path for your install).
   `accountId` is **your own** non-secret NomNomCam UUID. For an organization allowlist
   obtain each intended person's ID privately and verify you intend to fund
   that account. Do not publish IDs, email addresses, or a full allowlist.
   Deleting and recreating an account does not inherit its old ID. The
   organization-wide option below needs no account IDs.
2. Choose **one** mode below. Start from the regular production Compose file;
   add only its named overlay using `-f`. Without an overlay the base service
   mounts no Copilot secret. Do not put credentials in the environment file,
   SQLite, `/data`, a browser, a command line, an issue, or a backup. Do not
   mount a home, `.config/gh`, Copilot CLI data, a keychain or a workspace.

### One private operator seat (no GitHub App required)

Create a **new**, expiring [fine-grained personal access token](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate)
owned by your personal GitHub account. Grant just the **Copilot Requests**
account permission; do not grant repository or organization permissions. This
requires an eligible personal entitlement. A classic PAT, device-login token
or token borrowed from another person is not an alternative. If you prefer
not to provision a file, use My Copilot's device approval instead.

Provision the token out of band in `${DOCKER_DATA}/nomnomcam/secrets/copilot.token`.
Use an ordinary, non-symlink file owned by the configured container UID:GID,
mode **0400**, with one token (a trailing newline is fine). Keep the secrets
directory private. Set `NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS` to exactly
your own NomNomCam UUID. Add `-f deploy/compose.copilot-owner.yaml`. Multiple
IDs, an empty ID, a wildcard, or organization-key settings disable this mode.

### Shared notebook funded by an eligible organization

Follow GitHub's [server-to-server setup](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/server-to-server-tokens):
register a **dedicated GitHub App** with the **Copilot Requests organization
permission: Read-only**. Do not grant extra permissions, request user OAuth,
enable a webhook, or use an individual's token. Install the app on the
organization that agrees to pay. Its policy must permit Copilot requests
from GitHub App installations; not every organization is eligible.

Provision that app's RSA private key (PEM, 2048–8192 bits) in
`${DOCKER_DATA}/nomnomcam/secrets/copilot-app.pem`, with the same private
ownership and **0400** permissions. Set:

- `NOMNOMCAM_COPILOT_NOTEBOOK_APP_ID`: the app's numeric **App ID** (not its OAuth client ID).
- `NOMNOMCAM_COPILOT_NOTEBOOK_INSTALLATION_ID`: numeric **installation ID** for the paying organization.

Choose **one organization audience**:

- **Allowlist (default):** add `-f deploy/compose.copilot-org.yaml` and set
  `NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS` to 1–128 distinct verified NomNomCam
  UUIDs, comma-separated. An omitted or empty list, or `*`, never means everyone.
- **Every verified signed-in account:** add `-f deploy/compose.copilot-org-all.yaml`
  **instead of** the allowlist overlay. It sets
  `NomNomCam__Copilot__Notebook__Audience=all_verified_accounts`. Omit the
  `AccountIds` setting entirely. Unset `NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS` and
  `NomNomCam__Copilot__Notebook__AccountIds` in Compose's environment and env file;
  even an empty list conflicts with this mode.
  Guests and unverified signups cannot spend. This choice is **never supported
  for an operator's personal credential** or a user's My Copilot login.

**Billing warning:** organization-wide access lets every current **and future**
verified NomNomCam user spend the installation organization's Copilot credits.
On a public signup instance this includes strangers who verify their email;
NomNomCam verification is **not** a check for GitHub organization membership.
The per-account limits and 30-action/minute notebook limit still apply, but are
not a monetary cap. Use an allowlist if the organization does not intend to fund
future signups. Recreating an account does not restore its diary or My Copilot;
a newly verified account can nevertheless use organization-wide funding.

For either organization audience the server signs a short-lived
[RS256 app JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)
and posts **only** `{"permissions":{"organization_copilot_requests":"read"}}`
to `https://api.github.com/app/installations/{installation_id}/access_tokens`.
No redirects, editable mint URL, `/user` check, or repository scopes. Only an
exact, short-lived, read-only installation grant is cached in memory; the app
renews on use within five minutes of expiry. Failed exchange, revocation,
policy conflicts, and cancellation do not replay inference or try a user token.

### Deployment, rotation, and limits

For your chosen overlay, run the usual preflight **with the same Compose files**
before recreating the app. For example, from the project directory:

```sh
docker compose -f compose.production.yaml -f deploy/compose.copilot-owner.yaml config --format json |
  python3 tools/check-production-config.py
```

Pipe directly; do not print or save rendered Compose configuration (it can
include other service secrets). Without Compose, configure the same
`NomNomCam:Copilot:Notebook` settings (`__` instead of `:` for process
configuration). `Mode` is `disabled` (default), `operator_personal`, or
`organization`. The default `Audience` is `allowlist` and requires `AccountIds`.
Only `organization` also accepts `Audience=all_verified_accounts`, without `AccountIds`. Personal requires
`TokenFile=/run/secrets/nomnomcam-copilot-token`. Organization instead requires
`AppId`, `InstallationId`, and `PrivateKeyFile=/run/secrets/nomnomcam-copilot-app-key`.
Use the fixed paths as **single read-only file mounts** separate from the
diary data and keyring; no token value setting exists.

For rotation, stage a fresh dedicated credential for the **same payer**,
replace its file, recreate the app (single-file binds can retain the old inode),
and revoke the old credential at GitHub. Removing an account from the allowlist,
changing modes, or removing an overlay also requires recreating the app.
To exclude particular accounts from organization-wide funding, switch back to
the allowlist overlay and enumerate only the accounts the organization funds.
Disable the connector and revoke the PAT or suspend/uninstall the GitHub App
to stop new upstream use; an already-sent request cannot be recalled.
Disconnect in Account removes **only My Copilot**, never an operator credential.

The global notebook budget is 30 admitted catalog/availability/USDA/model
actions per minute per app process, in addition to the existing owner-specific
limits and bounded host concurrency. Only the installation token can be
shared; no SDK session, prompt, catalog, response, or inference context is
shared between requests. The pinned SDK 2.0.9/runtime 1.0.122 uses explicit
client/session tokens, `UseLoggedInUser=false`, Empty mode, denied tools and
verified managed settings; it must confirm the exact model or stop. Setup
status is local configuration/authorization, **not proof** of entitlement or
a live model test. Synthetic qualification does not validate any live plan.

On the signed status response, `status` and `canDisconnect` describe only
My Copilot. `notebook.available` and `notebook.billing` describe this
account's notebook configuration. On explicit use, 403 `copilot_notebook_unavailable`
means notebook funding is unavailable to this account; 503 with that code
means the selected notebook credential, grant or policy could not be verified.
For My Copilot, 409 `copilot_not_connected` means connect or reconnect that account. A `422`
model-selection error means check the same source's current catalog. None
of these errors authorize an automatic retry with another payer.

`409 copilot_authentication_failed` means the provider could not authenticate the **selected**
credential, not that My Copilot was disconnected. For Notebook Copilot, check the notebook’s
setup; a rejected installation grant is discarded without retrying or using a personal token.
Provider access, usage limits and rate limits have separate codes; see [Analyze troubleshooting](inference-w4.md#troubleshoot-an-unusable-suggestion).

## Set up My Copilot (optional BYO)

1. In GitHub **Settings → Developer settings → GitHub Apps**, register an
   [operator-owned GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).
   Give it a name and a homepage URL, select **Enable Device Flow**, and leave
   **Expire user authorization tokens** enabled where shown. Disable the
   **Active** webhook checkbox for this connector. Leave the callback and setup
   URLs blank and **Request user authorization (OAuth) during installation**
   unchecked: NomNomCam uses headless device approval, not a web callback.
   No additional repository or organization permissions or app installation
   are needed for device authorization or
   [checking the authenticated user](https://docs.github.com/en/rest/users/users#get-the-authenticated-user).
2. Copy the public **Client ID** from the app registration (not the numeric
   **App ID**). To enable the feature in the same NomNomCam app container, set
   `NomNomCam__Copilot__Enabled=true` and `NomNomCam__Copilot__ClientId` to
   that ID. The source and production Compose files also accept
   `NOMNOMCAM_COPILOT_ENABLED` and `NOMNOMCAM_COPILOT_CLIENT_ID` in the
   operator's environment file; see [the default-off example](../.env.example).
   Recreate the app container after changing the settings. If explicitly enabled
   without a valid Client ID, **Account** reports the setup problem without
   contacting GitHub. Local-only deployments can leave these settings unset.
   This **personal device flow** does not accept a secret file, PAT, Copilot CLI
   login, DevBox credential or custom endpoint.
3. Sign into NomNomCam using email, then choose **Connect my GitHub account**
   in **Account**. Enter the displayed one-time code only at
   [github.com/login/device](https://github.com/login/device), review the app
   shown by GitHub, and approve. Return to the same signed-in browser
   session. Cancelling, signing out or letting the challenge expire stops
   NomNomCam from using that code. Sign-out alone does not disconnect a
   completed account connection.

NomNomCam sends authorization requests by HTTPS to exactly
`https://github.com/login/device/code` and
`https://github.com/login/oauth/access_token`. Before giving an authorized
token to the server's Copilot provider, it checks credentials via
`https://api.github.com/user` without reading the GitHub profile. No
authorization request follows redirects. The connector requests GitHub's
documented `offline_access` for expiring tokens; this is not a permission
grant. It uses [device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token)
and [secretless device-flow refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens#refreshing-a-user-access-token-with-a-refresh-token).

The [Copilot SDK's per-user OAuth guide](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth)
supports GitHub App **user access tokens** (`ghu_`) and requires an active
Copilot subscription for each user. It does not specify an additional GitHub
App permission for this authorization path. The read-only **Copilot Requests** organization
permission documented for [server-to-server authentication](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/server-to-server-tokens)
applies to the separate organization mode, not this device flow.
Connecting does not grant Copilot entitlement, override organization policy,
or guarantee model access. A failed hosted request does not silently switch providers.

The separately gated [public food research](copilot-food-research.md) can
compare reviewed USDA references using one expressly selected connection. It is not
general web search, and connecting or typing a name never starts research.

## My Copilot disconnect and recovery

Access tokens, refresh tokens and pending codes are protected in the private
SQLite store by the existing ASP.NET Data Protection keyring, bound to the
NomNomCam account and GitHub Client ID. Keep the data and keyring private, ensure
backups are encrypted, and preserve the keyring across ordinary upgrades.
Expired or invalid authorization, GitHub SSO requirements, loss of the keyring
or a changed Client ID can require a new connection.
Choose **Reconnect my GitHub account** to authorize it again.

**Disconnect My Copilot** removes this account's locally stored credentials and
pending approval. It cannot revoke access on GitHub, undo an already-sent
request, erase data held by GitHub, or erase prior backups. To revoke the app
upstream, use [GitHub’s Authorized GitHub Apps settings](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps).
Deleting the NomNomCam account removes its local connection and pending
approval. The [offline restore workflow](operations.md#cold-backup-deletion-ledger-and-restore)
clears all Copilot authorizations from the staged database; surviving users
must reconnect My Copilot after promotion. Notebook Copilot keys, grants,
and allowlists are not in that backup. Leave the overlay off during restore
rehearsals. Review restored identities and the deletion ledger before
separately enabling any notebook funding on the promoted instance.
