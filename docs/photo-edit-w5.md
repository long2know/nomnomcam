# Photo and portion review (local beta)

In the signed-in **Add Meal** editor, **Use photo** opens a normal file picker.
Select a still JPEG, PNG or WebP (up to 10 MB and 24 megapixels). Export HEIC
as JPEG first. Choosing, changing, or clearing a photo doesn’t upload it. The
preview stays in this tab, and **Analyze photo** sends it to the notebook’s
server for processing by its local model, with no cloud fallback or image
storage. On a new meal, Analyze creates an empty, unlogged draft first.

The review separates the plate from background foods and alternative wholes.
It shows estimated amounts, ranges and questions; the server supplies the
projected draft total. **Apply to draft** saves the exact review as shown.
Supply nutrition or exclude any included row with unknown values. **Log meal**
(or **Save correction** for an existing meal) is a separate choice.

To adjust a saved row using **Ask for an edit**, choose an action and the row,
then enter a short note such as “Two serving spoons.” If the portion is
ambiguous, enter a measurement and choose a listed unit, e.g. **0.5 cup cooked**.
The offered amount is the saved amount, not a conversion. Check the
before/after and projected total before applying. Notes aren’t stored as a
conversation. Manual entry remains available without the model; if a draft
changed elsewhere, reload it before requesting a fresh review. For configuration
and API details, see [W4](inference-w4.md).

## Candidate acceptance

The hosted W5 PR job builds a local image only, without publishing it, then
calls `tools/w5-release-gate.sh`. The release workflow calls the same script
with its already loaded candidate, not an image built by the gate. From the
repository root, install the locked client dependencies and both pinned
Playwright browsers before running it:

```sh
npm --prefix apps/client ci
export PLAYWRIGHT_BROWSERS_PATH="$PWD/apps/client/.browser-cache"
npm --prefix apps/client exec -- playwright-core install --with-deps chromium webkit
W6_CANDIDATE_IMAGE="$candidate" W6_CANDIDATE_ID="$image_id" \
  W6_MANIFEST_DIGEST="$manifest_digest" W6_BROWSERS=chromium,webkit \
  tools/w5-release-gate.sh
```

For smoke only, explicitly use `W5_PR_SMOKE=1` instead of supplying a release
manifest digest. Still supply the reference and full image ID from your
locally built PR candidate. The gate checks the running container’s image ID
and requires both browser tests to execute and pass without skipping. It uses
its own networks, diary volume and fixture directory; it removes them on
exit. Mailpit uses only synthetic addresses. The fake Ollama endpoint is not
published to the host and is never part of the app image.

Without a Docker socket, publish Kestrel with the Expo export, stage a
disposable diary and local Mailpit, and configure the W4 local profile to
point to `node tools/w5-fixtures/fake-ollama.mjs` on a dedicated loopback port.
The profile is in `tools/w5-fixtures/profile.json`. Use a fresh
`W5_FIXTURE_CONTROL` directory containing a `mode` file set to `ready`, and
provide that directory to both the fake and the test runner. Use `W5_URL`
(mounted Kestrel URL) and `W5_MAILPIT_URL` (Mailpit UI URL) to run
`npm --prefix apps/client run test:w5` with `NOMNOMCAM_TEST_BROWSER=chromium`
or `webkit`. Both service URLs must be loopback. `W5_VISUALS=1` writes only
local, ignored synthetic screenshots; CI does not collect them.

Both browsers must abort their pending fetch on a manual edit, even after
browser garbage collection, and discard a valid late proposal without
changing the saved draft or diary. A browser fetch abort does not guarantee
an immediate HTTP disconnect at the server.
The API tests separately require a server-observed disconnect to cancel the
provider and release the account's inference slot.

The harness checks HTTP, schema, privacy and diary behavior. It does not
measure estimate quality or qualify the beta for promotion.
