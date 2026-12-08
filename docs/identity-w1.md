# W1 browser identity

The [v1 OpenAPI](../contracts/openapi.v1.json) paths are relative to `BASE_URL`.
The guest web preview works without SMTP or an operator-provisioned identity
key. No identity data is shared with other apps or installations.

## Browser API

1. `GET /api/v1/auth/session` returns `authenticated`, `available`, `csrfToken`,
   and `timeZone`. `available` means new sign-in is enabled and mail is
   configured for this transport, not that mail was delivered. `timeZone` is
   `null` for guests. An unsupported browser transport returns `available: false`
   and a null token. Keep the token in memory and use same-origin requests with
   cookies; never store a bearer token.
2. Send `POST /api/v1/auth/code` with `{ "email": "<address>" }`. The uniform
   `202` response contains `challengeId`, `status: "requested"`, and
   `expiresInSeconds: 600` from creation. Only SMTP delivers the six-digit code.
   The normalized address has a 60-second cooldown and five requests per rolling
   hour. The browser has a 10-second cooldown and eight requests per hour; an
   IPv4 `/24` or IPv6 `/64` has 30 per hour. Honor `Retry-After` on `429`.
   Missing configuration or a failed delivery returns `503 auth_unavailable`.
3. Send `POST /api/v1/auth/verify` with `{ "challengeId": "...", "code": "..." }`.
   A code stays with the requesting browser, expires after ten minutes, and
   can be tried five times. A later admitted request with the same purpose in
   that browser supersedes it. An expired, consumed, mismatched, or exhausted
   challenge returns `400 invalid_challenge` without identifying the cause.
4. Bootstrap again after verification or `POST /api/v1/auth/sign-out`: the
   antiforgery token is bound to the current identity. The session lasts up to
   30 days and is revoked at sign-out. `PATCH /api/v1/account/preferences` with
   `{ "timeZone": "America/New_York" }` updates a case-sensitive IANA zone
   (default `Etc/UTC`), visible to all the account's browsers on the next request.
5. To delete, request a new code with the account's own address and
   `"purpose": "delete_account"`, then send that `challengeId` and `code` in
   the JSON body of `DELETE /api/v1/account` from the same signed-in browser
   session. This revokes all sessions and invalidates prior codes for the account.
   A later independent sign-in creates a new account ID. Disabling new sign-in
   does not revoke sessions or prevent sign-out. Signed-in accounts can still
   request deletion codes if SMTP is enabled and configured; deletion never
   bypasses fresh verification.

Every mapped unsafe operation under `/api` requires the exact same effective
`Origin` and the `X-CSRF-Token` header from bootstrap. Responses use
`Cache-Control: private, no-store`; `application/problem+json` includes a
`code` and a `requestId` matching `X-Request-ID`. A missing or expired session
on a protected route with valid request protections is `401 authentication_required`.
No response contains an address or a session secret outside the HttpOnly cookie.
Sign-in treats surrounding whitespace and case as insignificant, normalizes
the domain to IDNA ASCII, and does not collapse plus tags or dots.

## HTTPS deployment

Set configuration via environment variables (`__` separates config segments):

| Variable | Purpose |
|---|---|
| `NomNomCam__DataDirectory` | Private persistent directory; `/data` in the image, `data` under the content root otherwise |
| `NomNomCam__Accounts__Enabled` | Enable new sign-in; off by default with canonical SMTP configuration |
| `NomNomCam__Smtp__Enabled` | Enable email delivery; off by default |
| `NomNomCam__Smtp__Host`, `NomNomCam__Smtp__Port`, `NomNomCam__Smtp__From` | Relay, port, and approved sender; the port defaults to 587 for STARTTLS or 465 for implicit TLS |
| `NomNomCam__Smtp__Security` | `starttls` (default, requires the upgrade) or `tls` (implicit TLS from connection start) |
| `NomNomCam__Smtp__Username`, `NomNomCam__Smtp__Password`, `NomNomCam__Smtp__PasswordFile` | Optional SMTP authentication; requires TLS, a username, and exactly one password source |
| `NomNomCam__BehindHttpsProxy` | Opt into an exclusive private HTTPS-terminator hop, off by default outside production Compose |
| `NomNomCam__TrustedProxies__0` | Alternative to `BehindHttpsProxy`; literal IP of the immediate HTTPS proxy, with more indexed entries for alternate peers |

With canonical configuration, enable both Accounts and SMTP for new sign-in.
Any `NomNomCam:Smtp` settings select that entire section: values are never
filled from `NomNomCam:Identity:Smtp`. The old SMTP section is supported when
the canonical section is absent and can still enable sign-in without the new
Accounts setting. An explicit Accounts setting always controls new sign-in.

For authenticated SMTP, prefer `PasswordFile`: mount a file containing only
the password read-only, owned by and readable only by the app UID
(`0400` or `0600` on Unix). Alternatively, supply `Password` from a private,
untracked operator `.env` file. Restrict access to the file, the Docker daemon,
and container inspection; don't print rendered Compose configuration or
environment values with real credentials. Do not put credentials into source,
image layers, logs, or public artifacts. There is no plaintext fallback or
certificate-validation override.

### Single persistent bind

Keep the data directory outside the public web root and accessible to the
configured app identity. On a fresh install the app generates its own random
32-byte lookup key, protects it with ASP.NET Data Protection, and atomically
creates `identity.lookup.v1` with owner-only permissions on Unix, even with
SMTP off. Data Protection also supports antiforgery and writes its XML keys
to `/data/keys`, which the app creates privately if missing. The app does not
change existing directory or file permissions. The stock XML ring is **not
itself encrypted** at rest; restrict host access, use encrypted storage and
backups, and keep a distinct directory per installation. Do not use symlinks
for the data directory, keyring directory, or lookup file.

Keep the whole `/data` bind together for restarts, upgrades, and restores,
including the SQLite database, `identity.lookup.v1`, and `keys/`. Stop the
app before copying the directory or use the documented W6 backup procedure.
If the database already exists and the lookup key is missing, invalid,
or cannot be unprotected, startup fails instead of creating a new account
namespace. Restore the original matching files; never generate a replacement
for an existing database.

An explicit `NomNomCam__Identity__KeyFile` still takes precedence for legacy
deployments. Use the original private file containing one base64-encoded
32-byte key; for a single-bind deployment keep it inside `/data` and point the
setting there. Preserve the same file with every restore. Do not switch a
database created with a legacy key to a newly generated key.

### HTTPS termination

Enable `BehindHttpsProxy=true` only when a trusted upstream terminates TLS
and is the **exclusive** route to the backend port. Publish the backend only
on host loopback, restrict other workloads' access to its network, and do
not enable this mode on a shared or publicly reachable listener. The proxy
must reject unapproved public hosts and preserve the approved `Host`
(including any nondefault public port) and browser `Origin`. The app accepts
only loopback, RFC 1918 IPv4, or unique-local IPv6 peers in this
mode, ignores forwarded headers, and treats the preserved request as HTTPS.
The private IP check is not sufficient access control on a shared network.
Network-based request throttling uses the proxy peer in this mode.

The alternative `TrustedProxies` mode trusts a single hop from a configured
literal peer; the proxy must remove client-supplied forwarding headers and set
both `X-Forwarded-Proto` and `X-Forwarded-For`. Forwarded host is ignored.
Configure neither mode when Kestrel serves HTTPS directly; raw HTTP does not
become HTTPS based on client headers. Do not combine the two modes. Every
browser write still validates Origin and antiforgery. Browser and session
cookies have a NomNomCam-specific name and path (`<BASE_URL>/api`), no Domain,
`HttpOnly`, `SameSite=Lax`, and `Secure` under HTTPS.

## Optional local mail catcher

Use only synthetic addresses (for example `me@example.test`) in this overlay.
The Mailpit UI is <http://127.0.0.1:8025>; SMTP stays on the Compose network.
Never use the overlay with a release database or key. The overlay deliberately
opts in to HTTP cookies **only for a loopback URL**.
Keep Compose's loopback-only host publishing in place; a Docker bridge may
forward that loopback listener to Kestrel. With
`NomNomCam__Identity__AllowLoopbackHttp=true`, the legacy overlay uses
`NomNomCam__Identity__Smtp__EnableStartTls=false`; canonical SMTP uses
`NomNomCam__Smtp__Security=none` for the same credential-free development
relay. This is limited to loopback browser hosts on a private hop. Do not
enable this option in release.

```sh
docker compose --env-file .env.example build
docker compose --env-file .env.example run --rm --no-deps --entrypoint sh nomnomcam -eu -c \
  'umask 077; if [ ! -e /data/identity.key ]; then head -c 32 /dev/urandom | base64 > /data/identity.key; fi'
docker compose --env-file .env.example -f compose.yaml -f compose.mailpit.yaml --profile mailpit up --wait
node tools/w1-mail-smoke.mjs
docker compose --env-file .env.example -f compose.yaml -f compose.mailpit.yaml --profile mailpit down
```

## Offline restore privacy

Account deletion atomically clears matching challenge material, deletes the
account (cascading to sessions, [GitHub authorization](github-copilot-connection.md)
and private diary rows), and records only its
opaque UUID and deletion time. `__identity_migrations` owns the tombstone
table; no diary migrations are run by the privacy tool. Tombstones expire at
32 days (the 30-day backup lifetime plus two days); cleanup runs at startup
and hourly while the app runs. Backups and ledgers remain sensitive even
though a ledger contains no address, digest, session, or diary data.

Run the published API DLL locally as the app UID. Set
`NomNomCam__DataDirectory` to the **absolute** private data directory containing
an existing `nomnomcam.db`. The directory must be writable for the lease even
though export opens SQLite read-only. Stop the source app for export and the isolated
restored app for reapplication; the commands cannot acquire the lease if a
W6-or-newer instance is using that directory. Do not remove the lock file or
run against an active older instance or another SQLite writer. Neither mode
starts a listener, reads an identity/SMTP secret, or needs the web bundle.

```sh
umask 077
NomNomCam__DataDirectory=/path/to/stopped-source dotnet NomNomCam.Api.dll --export-deletions > deletions.json
NomNomCam__DataDirectory=/path/to/staged-restore dotnet NomNomCam.Api.dll --reapply-deletions < deletions.json
```

Pass exactly one flag. Export writes one UTF-8 JSON object and a trailing LF
to stdout. Reapplication reads to EOF and writes nothing to stdout. Exit `0`
is success; `2` is invalid input, and `1` means the operation could not
complete (e.g. unavailable storage or export limit exceeded). On failure,
stderr contains only a JSON problem (`type`, `title`, `status`, `code`), never
ledger or SQLite details. Check the exit status before accepting an export
or promoting a restore.

The ledger is capped at **1,048,576 bytes** including whitespace, and **10,000
entries**; neither command truncates the result to fit. Version 1 shape:

```json
{"version":1,"exportedAtUnixMs":1796538600000,"deletions":[{"accountId":"f5728b4f-2ac5-4c03-96df-4a459ce726e8","deletedAtUnixMs":1796538540000}]}
```

Both times are positive UTC Unix milliseconds. The export covers the preceding
31 days; the export time must be less than 24 hours old at reapplication, and
neither time may be in the future (or a deletion after the export). IDs must
be non-nil lowercase canonical UUIDs, once each. An empty `deletions` array
is valid; unknown/duplicate fields, trailing data, missing fields, and
unsupported versions are rejected. Reapplication can migrate an older known
identity schema, then erases listed IDs and merges their original timestamps
in one transaction. Repeating the same ledger is safe. A conflicting
existing timestamp fails the transaction rather than extending retention.
An ID absent from the snapshot has no account, session or diary to erase;
the ledger is not an address-wide block and does not prevent new sign-ins.

Use a trusted ledger from the same installation, covering all deletions
through the final source write cutoff. Obtain a fresh export with writes
stopped, or in a recovery use only an independently protected ledger that is
known complete through that cutoff; a recent timestamp alone is not proof
of completeness. Verify the encrypted backup's authenticated provenance and
snapshot time separately: the command cannot tell when a bare SQLite file
was backed up. Never restore an archive older than 30 days or an archive for
which pre-tracking deletions cannot be ruled out; the migration cannot
recover tombstones for deletions made before it was installed. If any of
these checks fail, leave the restore private and stopped. Keep plaintext
ledger contents out of logs and packages, and encrypt and expire any saved
ledger alongside the backup lifecycle. Never mount or expose a retained
backup publicly before successful reapplication on the staged copy.

## Diary integration seam

- DI singleton `NomNomCam.Api.Storage.NomNomCamDatabase` exposes
  `ConnectionString` for the one `nomnomcam.db` and `DataDirectory`.
  Reuse it for every context (`Foreign Keys=True;Default Timeout=5`);
  bootstrap enables WAL. W1's scoped `NomNomCam.Api.Identity.IdentityDbContext`
  uses `__identity_migrations`. After `IdentityStorage.InitializeAsync` in
  `Program.cs`, the [diary module](../src/NomNomCam.Api/Diary/README.md)
  migrates its own context with `__diary_migrations` in the same file.
  Do not use `EnsureCreated`.
- `accounts(id TEXT PRIMARY KEY)` holds lowercase canonical opaque UUIDs.
  Use `account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE`
  for owned rows. Deletion relies on SQLite enforcing that FK on every connection.
- Map protected endpoints with `.RequireAuthorization()`. Derive ownership
  from `HttpContext.User.FindFirstValue(ClaimTypes.NameIdentifier)` and filter
  every account-scoped lookup by that value (return typed not-found for
  unowned rows). Do not accept an account ID from the browser. The current IANA
  zone is `HttpContext.User.FindFirstValue(IdentityClaims.TimeZone)` from
  `NomNomCam.Api.Identity`; authentication reads it from SQLite for every request.
  Origin and antiforgery middleware already cover mapped unsafe API routes.
- Run `dotnet restore NomNomCam.slnx --locked-mode`,
  `dotnet build NomNomCam.slnx -c Release --no-restore`, and
  `dotnet test NomNomCam.slnx -c Release --no-build`. With pinned Node and
  npm, run `npm ci`, `npm run typegen:check`, and `npm run typecheck` in
  `apps/client`. The hosted container workflow also delivers a real test code
  to the pinned local Mailpit service.
