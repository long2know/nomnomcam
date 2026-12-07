# Photo and portion review (local beta)

1. Open **Add Meal**. **Take photo** asks the browser to use the phone’s rear
   camera; a browser without capture support may open its picker instead.
   **Upload photo** always uses the ordinary file picker. To paste a copied
   image, press **Ctrl+V** or **Command+V** outside a text field, or select
   **Paste photo**. Browsers that don't allow clipboard access from the button
   show an area where you can tap and hold to paste, or you can upload a file.
   Only copied image data works, not image links. In guest mode, **Sign in
   for meal photos** takes you through email sign-in and back to the photo
   editor. Signing in never selects or uploads a photo.
2. Select a still JPEG, PNG or WebP (up to 10 MB and 24 megapixels). Export
   HEIC as JPEG first. Choosing, pasting, changing, or clearing a photo doesn’t
   upload it. **Analyze photo** sends the selected photo to the notebook’s
   server to process with its local Ollama model. There is no cloud fallback
   or stored image. On a new meal, Analyze creates an empty, unlogged draft
   first if analysis is available.
3. Check the itemized estimates, ranges, and projected draft total. Background
   foods and alternative wholes are separate from foods counted on the plate.
   **Apply to draft** saves the exact review as shown, clears the preview, and
   opens **Chat about this meal**. Dismissing a review neither applies it nor
   opens chat.
4. Ask about one food, for example: “It was two serving spoons of rice, not a
   cup.” If asked for a measurement, edit the quantity and choose a listed
   unit, e.g. **0.5 cup cooked**. The prefilled amount is the one in your saved
   draft, not a conversion. If the note is ambiguous, **Choose action or food**
   lets you identify the row and change explicitly. Review the before/after
   and projected total, then select **Apply to draft** if they’re right.
5. Add nutrition or exclude any included row with unknown values. **Log meal**
   (or **Save correction** for an existing meal) is a separate choice. Neither
   the photo nor chat suggestions are intake until you explicitly log.

Chat is for one edit to this draft, not general questions. The server uses
the current saved draft and the new note, not the photo. The latest exchange
stays in the open editor; it is not saved or resent as chat history. If the
draft changed elsewhere, reload it before requesting a fresh review.

Photo and chat are an opt-in local beta. **Check local model** tells you
whether Ollama is ready, not enabled in Compose, or unavailable. The notebook
operator can follow the [W4 local setup guide](inference-w4.md). **Manual
entry** and the guest sample do not require a model.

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

The browser gate checks the camera hint, normal picker, and paste behavior,
including the narrow-screen fallback. It doesn't operate a physical phone
camera or the phone's clipboard menu.

Both browsers must abort their pending fetch on a manual edit, even after
browser garbage collection, and discard a valid late proposal without
changing the saved draft or diary. A browser fetch abort does not guarantee
an immediate HTTP disconnect at the server.
The API tests separately require a server-observed disconnect to cancel the
provider and release the account's inference slot.

The harness checks HTTP, schema, privacy and diary behavior. It does not
measure estimate quality or qualify the beta for promotion.
