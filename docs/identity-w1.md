# W1 browser identity

The [v1 OpenAPI](../contracts/openapi.v1.json) paths are relative to `BASE_URL`.
The guest web preview works without SMTP or an identity key. No identity data
is shared with other apps or previous deployments.

## Browser API

1. `GET /api/v1/auth/session` returns `authenticated`, `available`, `csrfToken`,
   and `timeZone`. `available` means sign-in is configured for this transport,
   not that mail was delivered. `timeZone` is `null` for guests. An unsupported
   transport returns `available: false` and a null token. Keep the token in
   memory and use same-origin requests with cookies; never store a bearer token.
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
   A later independent sign-in creates a new account ID.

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
| `NomNomCam__Identity__KeyFile` | Readable file containing one base64-encoded random 32-byte key |
| `NomNomCam__Identity__Smtp__Host`, `__Port`, `__From` | SMTP server, port (default 587), and sender; each uses the prefix `NomNomCam__Identity__Smtp` |
| `NomNomCam__Identity__Smtp__EnableStartTls` | Defaults to `true`; disable only in the credential-free local overlay |
| `NomNomCam__Identity__Smtp__Username`, `__PasswordFile` | Optional authenticated SMTP pair; `PasswordFile` contains the password only, and requires STARTTLS |
| `NomNomCam__TrustedProxies__0` | Optional literal IP of the immediate HTTPS proxy; additional array entries allow alternative peers |

Use the container app UID (`1654` in the pinned image) for the data directory
and provision it as `0700`. Create the identity key once, with `umask 077`
and `openssl rand -base64 32` or an equivalent CSPRNG. Keep the same key across
restarts/upgrades, separate per deployment. Mount secret files read-only with
`0400` or `0600`, readable by the app UID only. Do not copy secrets into source,
image layers, logs, or plaintext environment settings. The SQLite database
and its WAL share the private directory; use SQLite-aware backups (or stop
the app before copying) and secure the key backup separately. Losing or
replacing the key invalidates sessions and prevents matching existing email
digests; do not generate a replacement on startup.

ASP.NET Data Protection (used by antiforgery, not by the identity lookup key)
uses the stable application name `NomNomCam` and persists its XML key ring in
`${NomNomCam__DataDirectory}/keys`. Use a separate data directory for each
installation, outside the public web root. The app creates `keys` as `0700`
on Unix and refuses to start when the private directory or key ring is unavailable. Own both with the
app UID and do not symlink them. The stock file-backed ring is **not encrypted
by ASP.NET** without a separately configured key encryptor such as a
certificate. Restrict filesystem access, use encrypted storage and encrypted
backups, and include the matching ring and identity key in the restore set.
Never copy either key into a container image or published artifact. Refresh
bootstrap once after upgrading from the old ephemeral ring.

Serve browser traffic over HTTPS. If a proxy terminates TLS, preserve the
public `Host`, remove client-supplied forwarding headers, and set both
`X-Forwarded-Proto` and `X-Forwarded-For`. Only one hop from an explicitly
configured trusted peer is applied; forwarded host is ignored. Don't publish
the app's backend port publicly. Browser and session cookies have a
NomNomCam-specific name and path (`<BASE_URL>/api`), no Domain,
`HttpOnly`, `SameSite=Lax`, and `Secure` under HTTPS.

## Optional local mail catcher

Use only synthetic addresses (for example `me@example.test`) in this overlay.
The Mailpit UI is <http://127.0.0.1:8025>; SMTP stays on the Compose network.
Never use the overlay with a release database or key. The overlay deliberately
opts in to HTTP cookies **only for a loopback URL**.
Keep Compose's loopback-only host publishing in place; a Docker bridge may
forward that loopback listener to Kestrel. Do not enable this option in release.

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
account (cascading to sessions and private diary rows), and records only its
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
