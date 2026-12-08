# Optional GitHub Copilot connection

NomNomCam continues to sign users in with email codes. Connecting GitHub in
**Account** gives the notebook a separate authorization owned by that
NomNomCam account. Connecting alone does not send diary inputs or activate hosted
inference. Users must explicitly choose GitHub Copilot and approve the hosted
request. GitHub processes only the inputs listed for that action, which can use
Copilot credits or count toward plan usage limits. The [local Ollama profile](inference-w4.md) retains its existing
`NomNomCam:AI:CloudAllowed=false` setting and never falls back to GitHub.

## Operator setup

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
   Neither overriding the GitHub endpoints nor supplying a GitHub App secret,
   private key, PAT, Copilot CLI login, or DevBox credentials is supported.
3. Sign into NomNomCam using email, then choose **Connect GitHub Copilot**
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
applies to installation access tokens, which this connector does not use.
Connecting does not grant Copilot entitlement, override organization policy,
or guarantee model access. A failed hosted request does not silently switch providers.

The separately gated [public food research](copilot-food-research.md) can
compare reviewed USDA references using this owner's connection. It is not
general web search, and connecting or typing a name never starts research.

## Disconnect and recovery

Access tokens, refresh tokens and pending codes are protected in the private
SQLite store by the existing ASP.NET Data Protection keyring, bound to the
NomNomCam account and GitHub Client ID. Keep the data and keyring private, ensure
backups are encrypted, and preserve the keyring across ordinary upgrades.
Expired or invalid authorization, GitHub SSO requirements, loss of the keyring
or a changed Client ID can require a new connection.

**Disconnect GitHub Copilot** removes the notebook's local credentials and
pending approval. It cannot revoke access on GitHub, undo an already-sent
request, erase data held by GitHub, or erase prior backups. To revoke the app
upstream, use [GitHub’s Authorized GitHub Apps settings](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps).
Deleting the NomNomCam account removes its local connection and pending
approval. The [offline restore workflow](operations.md#cold-backup-deletion-ledger-and-restore)
clears all Copilot authorizations from the staged database; surviving users
must reconnect after promotion.
