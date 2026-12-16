# NomNomCam web client

This Expo Router project exports a browser-only SPA. The guest notebook works
without an API or account. Today shows a labeled sample, Add Meal lets guests
try input controls without logging, and History distinguishes unavailable data
from an empty diary. Reloading clears guest edits.

Opening Account checks whether [passwordless email sign-in](../../docs/identity-w1.md)
is configured. The practice tray never opens an API session. Account uses browser
cookies with a same-origin request and a memory-only CSRF token. After sign-out
or verified deletion, the app discards private screen state and checks the new
session.

The sample bundles the versioned example in `../../contracts/examples/` and
calculates the rice-only correction locally. The signed-in diary uses the
[versioned server contract](../../src/NomNomCam.Api/Diary/README.md) for catalog
food, drafts and confirmed totals. Open it from Account or use a private diary
link (`?diary=1`); the bare guest routes do not need a session check. A saved
draft is not a logged meal. Confirming retries the same draft revision with the
same idempotency key; corrections and deletions never overwrite a stale version.
Leave unknown nutrients blank. For a manual food without a measured portion
or per-unit values, choose **Amount not measured**. You can log it without a
reference or model.

**Today** follows the account time zone, refreshing at midnight and when the
notebook regains focus. **Yesterday**, **Choose date** and History’s **View this
day** pin a calendar date (`?diary=1&date=YYYY-MM-DD`). The server’s totals count
the entire day, even when more meals are available in History. **Photo**,
**Describe** (`entry=chat`) and **Manual** start on the selected date; opening
a saved draft instead keeps its own time and entry zone. Opening a shortcut
doesn’t save anything or send an image or message. Describe and **Manual entry
→ Describe meal in chat** open the same Chat model/payer chooser without a
photo or hand-entered rows. Send prepares an unlogged parent, Apply saves a signed preview, and
Log meal remains separate. See [optional photo location and menus](../../docs/photo-edit-w5.md#optional-places-and-menus).
History groups entries by their stored diary date. The day shows the diary
time zone once; meals entered in a different zone show it beside their time.
Repeated local times require a choice.

In private History, search confirmed meals by dish, included ingredient, or
restaurant and combine that search with the date range. Search text stays in
memory while browsing, not in the page URL or browser storage. A saved meal can
link to similar confirmed dishes. **Use again** on a confirmed meal, recent
meal or photo match opens an unlogged draft for today without a photo, venue
link or model request. Review the portions and included foods, then choose
**Edit** on just the rows that need changes. Reloading the repeat link
restores the last saved rows, not unsaved edits.

Read each nutrient separately: **0 g** is a recorded zero, **0 g known** is a
subtotal with missing contributions, and **Unknown** means none is recorded.
Use **Fill missing nutrition** on an item to open a correction; **Save correction**
replaces that meal’s contribution. You can also leave gaps as they are.

On a confirmed meal, **Copy foods & portions** and **Copy totals** check the
current version before copying. Paste manually into a tracker such as
MyFitnessPal; there’s no tracker integration or automatic sharing. Only included
foods or their nutrition are copied, with unknowns and estimates marked. The
copy omits diary IDs, notes, location details, photos and chat history. If the
clipboard isn’t available, select the displayed text and copy it yourself.

Signed-in users can optionally [review a photo or an edit suggestion](../../docs/photo-edit-w5.md)
in the same editor. Local Ollama is the default. Signed-in editors can explicitly
compare two photo models and use a separate Chat model. **Add Meal → Meal photo → Photo model → Azure OpenAI**
uses the operator’s one image-capable deployment. Each Azure step requires approval; the operator pays.
Chat follows the verified model of this meal’s working estimate unless explicitly changed, and never sends its photo. **My Copilot** uses your
own GitHub device approval and plan. The operator or publisher registers one
device-flow GitHub App, not one per person. **Notebook Copilot**, if available to
your account, uses the operator’s individual seat (one authorized owner, no GitHub
App registration) or a paying organization’s eligible GitHub App installation.
Organizations can fund selected accounts or explicitly opt in to fund every
current and future verified signup. Account shows only your own access and
billing source, without contacting GitHub. See the
[operator setup guide](../../docs/github-copilot-connection.md#set-up-notebook-copilot).
Choose a connection to check its models; there is no default hosted model.
This tab remembers only your explicitly chosen model ID and effort per account,
mount, payer and task. After a reload, the active provider starts local; choosing
Copilot checks its catalog before restoring an eligible choice. A changed or
missing model or effort requires reselection. Sign-out clears these preferences.
Each hosted action identifies its inputs, connection, payer and model and needs
your approval. Switching connections cannot replay an approval, retry or USDA
comparison ticket. The guest routes remain local, and Apply to draft never logs
or changes a confirmed meal.

The shared header shows the build version on guest and signed-in pages. The
System appearance follows the browser's color preference. Light and Dark
override it; appearance is the only preference kept across browser sessions. Choose
System again to clear the override.

## Build and verify

From `apps/client`, with Node **24.23.0** and its bundled npm **11.21.3**:

```sh
npm ci
npm run typegen:check
npm run typecheck
npm run test:unit
npm run export:web
CHROMIUM_PATH=/path/to/chromium npm run test:web
CHROMIUM_PATH=/path/to/chromium node --test --test-name-pattern="everyday diary" test/diary.test.mjs
```

The browser check serves the actual export on loopback at its base path. It
checks the 320px and desktop layouts, keyboard focus, navigation and refreshes,
appearance overrides and system changes, draft discard, and the rice-only
correction and reset. The guest demo makes no API requests and persists no
diary data. Set `W3_SCREENSHOTS=1` to write local evidence under
`.cache/screenshots/<engine>/`. Set `NOMNOMCAM_TEST_BROWSER=webkit` to use the
installed Playwright WebKit instead of Chromium. If Chromium isn't installed, run
`PLAYWRIGHT_BROWSERS_PATH="$PWD/.browser-cache" npm exec -- playwright-core install chromium --only-shell`
and then `npm run test:web`.

The everyday diary check runs the export with intercepted, synthetic responses.
It exercises day rollover and backdating, recent repeats, corrections and
clipboard handling without a login, database or model. It checks that **Resume
unlogged meal** and reload show saved portions before capture tools at 320px
and 390px, while explicit `entry=manual` links open the full editor.

To test an already-running image, set `W0_URL` to its full mounted URL, such as
`http://127.0.0.1:8080/nomnomcam`, and run `npm run test:web`. This mode needs
no local export. Set `W0_BROWSER` or `CHROMIUM_PATH` to use an installed Chromium.
The browser tests expect `Development build` by default. For a stamped build,
set `NOMNOMCAM_EXPECTED_BUILD_VERSION` to the version without `v` and
`NOMNOMCAM_EXPECTED_BUILD_REVISION` to its commit.

With the optional loopback Mailpit setup in the identity guide, test real sign-in,
time zone changes, sign-out, verified deletion, and the private diary in Chromium:

```sh
W3_URL=http://127.0.0.1:8920/nomnomcam W3_MAILPIT_URL=http://127.0.0.1:8025 npm run test:e2e
```

The test uses synthetic `example.test` addresses. It skips unless configured and
requires both services to be reachable at `127.0.0.1`. It saves and reloads an
unlogged draft, retries confirmation after a dropped response, then verifies
history, rice correction, discard and removal against the actual API. It also
searches for a saved dish, follows a similar-dish link, and verifies that using
it again doesn't change today's totals until it is explicitly logged.

Run `npm run typegen` to regenerate the checked-in TypeScript types from the
[served v1 contract](../../contracts/openapi.v1.json). Only operations listed
in `paths` are mounted. See [offline public venues](../../docs/public-venues.md)
for the search, explicit place preview and attribution contracts.
`meal-chat` uses the ordinary Chat selection and exact signed preview. Venue
search and menu lookup are independent local reads: a public place is not a
nutrition reference. A menu choice requires an explicit listing and
`listed_serving` amount for the intended row, not a second copy of the food.

## Hosting contract

`npm run export:web` writes `dist/index.html`, Expo's assets, and
`dist/build-base.json` (`{"baseUrl":"/nomnomcam"}` by default). Serve the assets
from the build’s base path and serve `index.html` for the Today, Add Meal,
History, Account and guest sample SPA routes, plus `/meal/<guid>` for private
meal details. Serve the API under the same base path. No Expo server or SSR runs
in production.

Expo's `web.favicon` exports `favicon.ico` at the build's base path and links it
in the initial HTML. The icon uses the notebook plate stamp; the checked-in
`assets/nomnomcam-favicon.png` is a transparent 48×48 rasterization of
`assets/nomnomcam-favicon.svg` at 1× from the pinned Playwright Chromium.
Expo creates the 16, 32, and 48 px ICO entries from that PNG.

The Docker export inlines its `VERSION` and `REVISION` build arguments (the
same values as the OCI labels) via `EXPO_PUBLIC_BUILD_VERSION` and
`EXPO_PUBLIC_BUILD_REVISION`. Regular local exports and image builds without a
version show `Development build`. There is no runtime version setting or
metadata request. Serve the HTML entry with `Cache-Control: no-store` so a
reload after an image update can pick up the new content-hashed script.

Set `BASE_URL=/` to build for an origin root, or set a path such as
`BASE_URL=/preview/nutrition`. Each segment allows only ASCII letters, digits,
hyphens, and underscores. A single trailing slash is removed from non-root
paths. Build and host with the same base path; it cannot change at runtime.
Use that same `BASE_URL` when running the browser check on a non-default build.
