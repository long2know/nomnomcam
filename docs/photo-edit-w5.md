# Photo and portion review (local beta)

1. In signed-in **Add Meal**, choose **Meal photo**. **Take photo** asks the browser to use the phone’s rear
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
   server to process with its local Ollama model. There is no cloud fallback,
   and analysis does not keep the image. On a new meal, Analyze creates an
   empty, unlogged draft first if analysis is available.
   You can also choose [**Find similar saved meals**](photo-matching.md)
   before Analyze to compare against your own kept photos without using Ollama.
3. Check the itemized estimates, ranges, and projected draft total. Background
   foods and alternative wholes are separate from foods counted on the plate.
   Open **Chat** to see working totals and ask questions like
   “What did the photo find?” or “What about macros?” **Enter** or **Send**
   sends your message; **Shift+Enter** adds a new line in the browser. Nutrition
   answers use the displayed preview or saved draft, even when Ollama is
   unavailable. Excluded foods don’t count, and unknown values aren’t zero.
   **Review original photo** returns to the original estimates.
4. Describe one correction at a time in your own words, for example: “It was
   two serving spoons of rice, not a cup.” When Chat asks for a measurement
   for a named row, you can reply “half a cup” or use the quantity and unit
   controls. The prefilled amount comes from the current preview or saved
   draft, not a conversion.
   If a note is ambiguous, **Choose action or food** lets you identify the row
   and change explicitly. Corrections can build on a pending photo review or
   the latest working Chat preview without saving intermediate steps. When
   you’re done refining, **Apply to draft** saves the latest preview exactly
   as shown. After revising the photo in Chat, applying it, or changing the
   draft by hand, the original estimates are a read-only reference.
   If the model is busy or times out, your message stays in the composer.
   Send again when ready; Chat never retries the correction on its own.
5. The app calculates nutrition for catalog foods. For unknown foods, choose
   a catalog match, enter nutrition by hand, or exclude the item. **Log meal**
   (or **Save correction** for an existing meal) is a separate choice. Neither
   the photo nor chat suggestions are intake until you explicitly log.
6. To keep the current photo with a new meal, check **Keep photo with logged
   meal** before choosing **Log meal**. It starts off for every selection; old
   consent does not carry over when you clear or replace the photo. The server
   keeps a sanitized JPEG (up to 2 MiB) only with a successful confirmation.
   Keeping does not need Analyze or a model. If the result is uncertain,
   retry that same confirmation before making changes. If the server rejects
   the upload and the meal was not logged, you can retry or choose
   **Log without photo**.
7. Open a confirmed meal to view its picture or choose **Attach photo**,
   **Replace photo**, or **Remove photo**. Choosing an attachment only
   previews it until you explicitly save it. History shows thumbnails only
   for confirmed meals with a saved photo in your private diary.

Chat answers questions about this meal and proposes one correction at a time,
not general conversation. Nutrition answers don’t contact the server. For
corrections, the server uses the saved draft or an authenticated working
preview, the new note, and the selected row when needed, not the photo or
earlier messages. If the only available source is an original read-only
photo review, Chat can explain its nutrition but you must analyze again or
save foods before requesting a correction.

The working photo, original review, and recent chat messages live only in the
open editor tab. Clearing, closing, or replacing the photo removes its reference
and review. Leaving the editor, reloading the browser tab, discarding or
logging the draft, or signing out clears the whole workspace. If the draft
changed elsewhere, **Reload saved draft** updates it without removing the
conversation or the read-only photo review.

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
and requires every browser test to execute and pass without skipping. It uses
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
camera or the phone's clipboard menu. On the real signed-in Add Meal route,
synthetic cases verify menu photo review and exact typed lookup, on-device
barcode decoding against the bundled USDA catalog, and recipe photo/text
review and portion calculation. A restaurant case checks a published half
serving without invented grams and that the optional description survives
saving and appears in History only after explicit logging. None of the
intakes logs a meal automatically.

The kept-photo cases check that a manual meal can retain a photo without
calling the model, default photo analysis and logging do not retain it, and
an interrupted confirmation retries the original media, revision and key.
They use synthetic Mailpit accounts and images to check replacement,
removal, and private retrieval on the same mounted route in a second session.
The matcher case checks an empty result, unavailable-state fallback, a
real CPU-backed candidate, and explicit reuse of the current meal version.

The meal Chat case checks that a typed nutrition question sends no request,
shows all four nutrients from a known rice estimate, and works when the model
is unavailable. It also checks that successive corrections use the exact
pending server preview and never save or log intermediate steps.

For plate or chat review, both browsers must abort their pending fetch on a
manual edit, even after browser garbage collection, and discard a valid late
proposal without changing the saved draft or diary. A browser fetch abort
does not guarantee an immediate HTTP disconnect at the server.
The API tests separately require a server-observed disconnect to cancel the
provider and release the account's inference slot.

The harness checks HTTP, schema, privacy and diary behavior. It does not
measure estimate quality or qualify the beta for promotion.
