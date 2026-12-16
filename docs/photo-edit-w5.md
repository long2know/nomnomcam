# Photo and portion review

## Start without a photo

In **Manual entry**, choose **Describe meal in chat** beside **Add item**.
It opens the ordinary meal conversation, floating on a roomy desktop and inline
on a phone. Choose **Chat model** to pick the local model or an eligible text
model and payer. Nothing is sent just by opening Chat. A hosted send asks for
fresh approval: your words may include a dish, restaurant and locality, but
Chat never sends an image, embedded GPS or the transcript.

**Azure OpenAI** is an independent choice for meal photos and Chat. Selecting it checks
this notebook’s configuration, not Microsoft or GitHub. If configured, the
chooser shows the one operator deployment. Review **Send once to Azure OpenAI**
to send that turn for Microsoft processing at the notebook operator’s expense.
Cancel sends nothing. If unavailable, ask the operator about [Azure
setup](operations.md#azure-openai-for-meal-photos-and-chat) or explicitly choose another source.

Describe the meal in one message, for example “I had a burger, steak fries
and ranch at Red Robin in Kent, WA.” Only Send starts an empty, unlogged
draft if necessary. Unsaved manual work requires an explicit save decision.
Review the individual foods, unknown amounts and any **rough model ranges**.
The default preview keeps unstated quantities unknown. If the notebook offers
**Use suggested portions**, compare its named assumptions first. That button
selects a second signed preview from the same response, with rough Chat
estimates—not official menu nutrition or measured servings. **Use stated
portions only** switches back before refining. Neither choice contacts a model,
saves or logs anything. Only **Apply to draft** saves the selected preview.
Eligible estimates for a stated amount can already appear in the default
preview; genuinely unresolved foods stay unknown. The restaurant/locality are
meal details, not foods. A correction such as “Actually Renton, and half the fries”
can update the locality and one known portion together. If the fries’ original
amount is unknown, the preview keeps Renton, leaves the rows alone, and asks
how much you ate. Answer that question to refine the signed preview without
saving between turns. **Log meal** is always separate. You can log what you
ate even if the amount or nutrition is unknown. Included foods stay in the
meal; known nutrients appear as a subtotal, not a complete total. Use **Edit
meal** later if you learn more. Manual editing works without an available model.

## Optional places and menus

**Find a venue** searches the notebook’s limited offline OpenStreetMap index,
not the web. Type a city, area or ZIP and optionally filter by restaurant name.
On a meal photo with readable embedded coordinates, **Near this photo** sends
the point in a private request body only when you choose that button. There is
no live location permission or automatic place search. A typed area replaces
the photo context. Check names, locality, public street and approximate
distance, when available. **Show local pins** draws the numbered public venue
points, north up with an approximate scale. Only when opened on results from
**Near this photo**, a dashed **P** marks the approximate capture area. The
diagram makes no network request and displays no coordinates. Changing the area
or replacing/clearing the photo removes that marker; typed-area results never include it.
Choose **None of these** if no listed branch fits.
Choosing a branch is separate from **Review selected venue** and **Apply to
draft**. Dismissing a place change restores its previous working meal preview
if that preview is still valid. Only the public place reference is retained, not the capture point.
You can keep your own restaurant/locality text without selecting a branch.

**Check a published menu** looks up one selected food in the [bundled
restaurant nutrition catalog](restaurant-catalog.md), not at the photographed
location. A venue such as Red Robin can be listed without any published menu
in this catalog. For a supported chain, verify the listing and enter the
listed servings you ate. After applying any signed preview, **Replace this
food with listed serving** changes just that editable row. It does not append
another entrée, guess an amount or save the change.

## Start with a photo

1. In signed-in **Add Meal**, choose **Meal photo**. **Take photo** asks the browser to use the phone’s rear
   camera; a browser without capture support may open its picker instead.
   **Upload photo** always uses the ordinary file picker. To paste a copied
   image, press **Ctrl+V** or **Command+V** outside a text field, or select
   **Paste photo**. Browsers that don't allow clipboard access from the button
   show an area where you can tap and hold to paste, or you can upload a file.
   Only copied image data works, not image links. In guest mode, **Sign in
   for meal photos** takes you through email sign-in and back to the photo
   editor. Signing in never selects or uploads a photo.
2. Select a photo (up to 10 MiB and 24 megapixels). The web picker can also
   [prepare one still from a phone photo or animation](#which-still-is-selected).
   Choosing, pasting, changing, or clearing a photo doesn’t upload it.
   **Analyze photo** sends the displayed still to the notebook’s
   server to process with its local Ollama model by default. There is no automatic cloud fallback,
   and analysis does not keep the image. On a new meal, Analyze creates an
   empty, unlogged draft first if analysis is available.
   You can also choose [**Find similar saved meals**](photo-matching.md)
   before Analyze to compare against your own kept photos without using Ollama.
3. Check calories, carbs, protein and fat **in the first photo review**.
   The amount is approximate: a catalog row names its publisher, while an
   **AI estimate** shows rough values and a range for that portion. When an
   included food is unresolved, the **subtotal** counts only known nutrients;
   it is not the whole meal. You may identify the missing food and portion in
   Chat or enter nutrition by hand. Exclude foods only if you didn’t eat them.
   Background foods and alternative wholes don’t count.
   Open **Chat about this meal** for a conversation about the working plate.
   Ask questions like
   “What did the photo find?” or “What about macros?” **Enter** or **Send**
   sends your message; **Shift+Enter** adds a new line in the browser. Nutrition
   answers use the displayed preview or saved draft, even when Ollama is
   unavailable. Excluded foods don’t count, and unknown values aren’t zero.
   Use **Calculate nutrition** (or ask “work out macros”) for a breakdown.
   If anything is missing, the notebook privately checks its bundled food
   references. An incomplete row still contributes each known nutrient to the
   subtotal. Compare the suggested
   sources and documented servings, enter the amount actually eaten, and
   choose **Use reference in preview**. A standard tablespoon shown for
   comparison is not an assumption about what you ate. Ask about a single
   food to see its source and any available estimate ranges too.
   If you identify an unmeasured sauce (“That sauce is ranch”), the replacement
   can offer a serving right away. For example, regular USDA ranch is about
   **64.5 kcal for 1 tbsp (15 g)**, not verified restaurant nutrition.
   Choose **Use estimated** to preview that assumption, **Change amount** to
   enter your own (2 tbsp gives 129 kcal), or **Leave unknown**. A compatible
   amount stays in place. These choices don’t call a model or log the meal.
   **Review original photo** returns to the original estimates.
4. Describe one correction at a time in your own words, for example: “It was
   two serving spoons of rice, not a cup.” When Chat asks for a measurement
   for a named row, check **Adjusting** next to the message field. You can
   reply “half a cup”, “Actually, half a cup” or “It was half a cup”, or use
   the quantity and unit controls. The prefilled amount comes from the current
   preview or saved draft, not a conversion.
   If a note is ambiguous, **Choose action or food** lets you identify the row
   and change explicitly. Corrections can build on a pending photo review or
   the latest working Chat preview without saving intermediate steps. When
   you’re done refining, **Apply to draft** saves the latest preview exactly
   as shown. After revising the photo in Chat, applying it, or changing the
   draft by hand, the original estimates are a read-only reference.
   If the model is busy or times out, your message stays in the composer.
   Send again when ready; Chat never retries the correction on its own.
5. Applying a photo saves the reviewed values and their sources; it does not
   turn an AI estimate into measured intake. For unknown foods you can leave
   nutrition blank, choose a catalog match or enter your own values. **Log meal**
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

### Which still is selected?

Take, Upload and Paste use the same local selection for meal, menu and recipe
photos. The picker inspects bounded TIFF GPS data in JPEG APP1, PNG `eXIf`,
and WebP `EXIF` (primary image only). Valid coordinates are optional, local
to the meal attachment, and cleared with it; missing or invalid values do
not invalidate food photos. GPS-bearing stills are re-encoded on the device
before preview, matching, analysis or keeping. HEIC/GIF do not provide a
location hint here. Ordinary JPEG, PNG and WebP without GPS are normally
unchanged; the server always sanitizes images. For these
additional formats, the browser prepares **one** still before showing the preview:

- **JPEG Motion Photo:** use the primary shutter JPEG, not a decoded video
  frame or a guess from its timestamp. The picker recognizes Google's
  [Camera/Container XMP layout](https://developer.android.com/media/platform/motion-photo-format)
  and legacy Google Camera `MicroVideoOffset` with a bounded MP4/MOV container.
  One Pixel layout also carries three named camera diagnostic records before
  the indexed movie. Only the recognized bounded layout is discarded, not
  arbitrary bytes after JPEG end-of-image. The picker checks the video
  container and track boundaries; it never decodes video or audio.
  An explicitly listed Ultra HDR gain-map JPEG is auxiliary, not a second
  exposure; the preview uses the normal display image without HDR enhancement.
- **Animated PNG:** use the complete PNG default image, including a separate
  poster when the animation starts on a different frame.
- **Animated WebP and GIF:** there is no designated key photo. Within the first
  six frames (at most 48 MP of frame decoding), prefer the visible composite
  nearest the middle of that prefix. Color/gray content wins over empty,
  nearly white or black frames; ties favor the earlier frame. The first six
  are not a search for the “best” moment. Blending, transparency and disposal
  are applied before freezing the image. Files with over 256 frames or an
  unsupported layout need an exported still. The 256-frame cap also applies
  to APNG.
- **iPhone Live Photo:** choose its still image, **not the separate MOV**.
  A still HEIC/HEIF with a recognized HEVC image layout works only when the
  browser has the native image decoder. Otherwise select the key photo in
  Photos and export/share it as JPEG. Videos, HEIF sequences, undocumented
  vendor trailers and arbitrary concatenated JPEGs are not converted.

The prepared image is oriented, limited to a 1,600-pixel long edge, and
contains no original metadata, clip or audio. The preview, matching, model
comparisons and optional retention all use this same still. The server still
revalidates every upload, strips metadata, and produces its own sanitized JPEG;
transparency is flattened on white there. If a different moment is important,
export that frame yourself and review the replacement preview. Barcode capture
remains a separate on-device decoder; it does not upload photos.

The two-document **Copy** icon beside each turn’s speaker and local time copies its displayed plain
text, including source labels, AI estimate ranges, and foods not counted
in the subtotal. The meal-figures button above a partial or estimated
conversation jumps back to its current nutrition summary. If the browser denies
clipboard access, select the text and use the device’s copy command. Paste
ordinary text directly into **Meal message**. **New chat** clears the local
thread, not the photo, unsent message, working preview, draft or diary.

On larger web displays, chat uses the notebook width and places its optional
controls beside the conversation when there’s room. Choose **Float chat** to
work alongside the diary. Drag **Move** or the bottom-right **Resize** handle,
focus a handle and use the arrow keys (Shift for larger steps), or click it
for step buttons. **Reset** restores the starting window size and position;
**Dock chat** puts the same conversation back in the page. A narrow or short
viewport docks automatically. These controls don’t send a message, approve a
model request, change the preview, or save anything.

Chat answers questions about this meal, not unrestricted conversation.
Questions about a food or its uncertainty can use the selected Chat model.
Straight breakdowns use already-displayed values; source lookup for missing
nutrition uses the private notebook API, **never a model**. Chat sends the
new message and saved or signed working basis to the notebook—not an image
or transcript. An old original photo remains a read-only reference, not an
editable source. Reference selection and conversation do not save or log.

The working photo, original review, and recent chat messages live only in the
open editor tab. Clearing, closing, or successfully replacing the photo removes
its reference and review. A canceled or unreadable replacement leaves the
previous photo and review available. Choosing a replacement cancels pending
send approvals and turns off **Keep photo** even if the file fails validation.
Leaving the editor, reloading the browser tab, discarding or
logging the draft, or signing out clears the whole workspace. If the draft
changed elsewhere, **Reload saved draft** updates it without removing the
conversation or the read-only photo review.

### Resume a saved draft

**Save unlogged draft** and **Apply to draft** put the saved draft’s ID in
the editor link without closing your work. Refreshing that link restores the
last saved foods, portions, exclusions and meal time, not the photo, chat,
unsaved edits or approvals. Signed-in **Today** lists drafts with food rows.
**Resume unlogged meal** shows the meal name and saved portions first, with
estimates and exclusions marked. Choose **Edit** beside a food to change its
amount or exclude it. **Meal photo** and **Chat** remain optional. **Resume
correction** opens the correction editor, not a new meal.

The list refreshes with Today when you return to the tab, without reloading
an active editor. Drafts expire seven days after the last save. Resuming a
draft neither calls a model nor logs a meal.

An unapplied review lasts up to **15 minutes**. Apply or dismiss it before
editing the meal name, date or time. If it expires, the warning by **Log meal**
or **Save correction** explains what stayed in the saved version. **Restore
wording** puts the correction back in Chat *without sending it*. Check the
wording and request a fresh review, or choose **Keep saved version**. Neither
choice logs anything or reuses a proposal or approval.

**Check local model** tells you
whether Ollama is ready, not enabled in Compose, or unavailable. The notebook
operator can follow the [W4 local setup guide](inference-w4.md). **Manual
entry** and the guest sample do not require a model.

## Optional hosted models and comparisons

New meals start with **Local · Ollama**, even when GitHub Copilot is connected in Account.
Open **Photo model** or **Chat model**, then choose **My Copilot** (your plan)
or **Notebook Copilot** (the notebook owner’s individual seat or the paying
organization) to check that connection’s available models. [Account setup](github-copilot-connection.md)
explains the difference. Opening the editor or
opening model settings does not fetch models. Only eligible models and their
reported reasoning levels (including Max only if listed) are offered; **Model
default** sends no effort override. Changing a model never runs it.

- **Photo:** Analyze normally uses one local call. In **Add Meal → Meal photo → Photo model**
  choose **Azure OpenAI** for the operator’s exact deployment. Meal photos require image input;
  the local configuration check does not verify that capability. With a hosted choice, read
  the data and billing notice and choose **Send once to Azure OpenAI** or **Send once to GitHub**
  to send one sanitized image. **Cancel** sends nothing. Keeping a photo with a logged
  meal remains a separate, local choice.
- **Compare:** Under a fresh first review, **Compare with another model** keeps
  estimate A. Pick a different model and choose **Get a second opinion** for
  estimate B on the *same* image and draft revision. A timeout, cancellation
  after sending, quota or temporary failure can offer **Retry estimate B** once.
  Wait for any cooldown, then explicitly retry the same source, model and reasoning
  effort. A hosted retry needs fresh consent and may cost additional credits.
  It never reruns A or automatically chooses B. Compare foods by
  name, portions, counted/excluded foods, unknown nutrition, assumptions and
  projected totals. Agreement isn’t proof of accuracy.
- **Optional reviewer:** After two valid candidates, **Ask a reviewer about
  differences** and **Request one advisory** are separate from comparing
  them yourself. The notebook checks both signed sources and sends one sanitized
  image and bounded structured candidate estimates. A hosted reviewer needs
  its own confirmation and may use additional credits. Its lean or uncertainty
  never chooses, edits, applies or logs a candidate. **Retry advisory** can be
  used once after a temporary failure while both signed sources are current.
  There is no automatic retry. You can still choose yourself if retries run out.
- **Working review:** Select A or B to review/apply it, or use **Use A in chat**
  or **Use B in chat**. When correcting a working photo estimate or after
  applying it, Chat defaults to that estimate’s verified model. For Copilot
  this includes the same connection, payer and reasoning effort. For Azure it must be
  the exact deployment used for the selected estimate, not the advisory. For Ollama
  the photo’s tag must also be qualified for Chat. If the exact choice can’t
  be verified, choose a Chat model explicitly; nothing falls back or runs.
  An explicit Chat choice (including Local or Azure) takes precedence. An informational
  breakdown is a **Notebook calculation** with no model request. A hosted
  turn requires fresh confirmation for the new note and relevant
  structured food fields (up to six candidate food labels for interpretation),
  not an image, previous turns or saved history. Apply
  saves only the current signed preview; Log is still separate.
- **Menu and recipe:** Explicit menu/recipe *reading* can use a hosted
  model. It receives the selected sanitized image or the recipe text in the
  field. Separately, [name suggestions](food-reference-search.md) can send an explicitly entered public food
  query to the selected text model after confirmation. Ranked local search, ingredient lookup, portion calculation, barcode
  decoding, restaurant catalog, history and private saved-photo matching do
  not use these model choices.

### Plan one analysis workflow

**Analyze photo** still performs only the one selected analysis. To plan the
calls together instead, open **Analysis workflow** beside it. Start with A
(local by default); optionally include a different eligible vision model for
B, and optionally one advisory on A and B. B sees the same photo, not A's
answer. The advisory uses the same sanitized photo and differing food estimates
from the two signed results. Current results in this tab are reused.

Choose **Review one-run plan** to see each step’s source, payer, model, reasoning, inputs
and maximum new generations. Allow each Microsoft Azure or GitHub step separately, then choose
**Run these … steps** once. Nothing is sent just by choosing models or
declining the plan. Approvals do not carry over. A new meal needs one empty,
unlogged draft; the workflow never applies an estimate or logs a meal.
Insufficient access, a changed model, a clarification, an expired proof or
a failure stops the sequence rather than switching models. **Cancel workflow**
stops unstarted steps; a request already sent may have used credits. Earlier
valid results remain available. A failed B or advisory is not retried by a
workflow; close it to check the ordinary comparison's manual retry option.

**Use A in chat** or **Use B in chat** opens that working review. Switching
candidates changes the default, not an explicit Chat choice. The advisory
never chooses a model for Chat, and your typed message stays yours. Opening
Chat sends nothing. A hosted correction still needs fresh consent for that
note and the relevant structured foods, never the photo or prior transcript.

The active provider, comparisons and consent are never saved. For each task and
payer, this tab can remember only your explicitly chosen model ID and reasoning
effort, scoped to your verified account on this notebook. Reload starts local;
choosing a Copilot source checks its latest catalog before restoring a choice.
If the model, capability or effort is no longer available, choose again. Clearing or
replacing a photo removes its candidates; edits, expiry and changed revisions
prevent stale Apply. Disconnecting invalidates hosted proof use in the editor.
Leaving, reloading or signing out clears the workspace. Nothing retries or
switches providers automatically on an error, and manual entry stays available.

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

For the focused Azure connector check, build the Expo export with
`BASE_URL=/nomnomcam npm --prefix apps/client run export:web`. From the repository root,
run `NOMNOMCAM_TEST_AZURE_BROWSER=chromium dotnet test tests/NomNomCam.Api.Tests -c Release --filter FullyQualifiedName~AzureBrowser`
and repeat with `webkit`. This uses a fresh loopback notebook, separate synthetic accounts, real
proposal signatures and fake provider responses. It neither contacts Azure nor tests its accuracy.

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
camera or the phone's clipboard menu. A synthetic shutter JPEG with a real
green H.264 clip, transparent GIF/WebP deltas and an APNG poster check the
displayed pixels, not just HTTP success. The test compares the preview bytes
to matching, signed Analyze and explicit Log uploads, then checks the saved
JPEG pixels. It also exercises cancellation and HEIC key-photo guidance on
platforms without a decoder. On the real signed-in Add Meal route,
synthetic cases verify menu photo review, ranked typed lookup, label-backed piece counts and optional model rephrasing, on-device
barcode decoding against the bundled USDA catalog, and recipe photo/text
review and portion calculation. A restaurant case checks a published half
serving without invented grams and that the optional description survives
saving and appears in History only after explicit logging. None of the
intakes logs a meal automatically.

For phone-format compatibility, the public AndroidX Media
`pixel-motion-photo-2-hevc-tracks.jpg` and `ultraHDR.jpg` were checked locally
in Linux Chromium and WebKit. Each preview had the oriented primary JPEG’s
expected 1,600-pixel long edge; the 32×32 thumbnail mean absolute RGB error
after resizing and re-encoding was below 4/255. Neither file was uploaded. These file checks do
not qualify a physical phone, every vendor trailer, or an iPhone HEIC decoder.

The kept-photo cases check that a manual meal can retain a photo without
calling the model, default photo analysis and logging do not retain it, and
an interrupted confirmation retries the original media, revision and key.
They use synthetic Mailpit accounts and images to check replacement,
removal, and private retrieval on the same mounted route in a second session.
The matcher case checks an empty result, unavailable-state fallback, a
real CPU-backed candidate, and explicit reuse of the current meal version.

The meal Chat cases check that a simple breakdown sends no request,
shows all four nutrients from a known rice estimate, and works when the model
is unavailable. They also check that successive corrections use the exact
pending server preview and never save or log intermediate steps. A synthetic
rice-and-dressing conversation checks ordinary read-only questions, Copy,
typing and scrolling, private source choice with a measured portion, and an
explicit Apply after New chat. Running with `W5_VISUALS=1` outside CI stores
the phone and desktop views in local `artifacts/meal-chat-ui/`.

The floating-window case starts with synthetic manual rice, checks a real
signed correction, and exercises pointer, keyboard and step adjustments,
browser resizes, clipboard feedback and return to inline chat. Both browsers
must preserve the unsent note, payer, Chat model and reasoning effort,
conversation and exact signed basis without an extra inference request,
Apply or Log. A separately confirmed fixture reply keeps its own provider
label in Copy even after the current picker changes.

The initial-macros case uses authored synthetic pixels and a fake vision
reply for mixed chicken, mashed potatoes and unidentified sauce. Both browsers
must show the rough ranges, the USDA potato values rather than the model’s
guess, and a two-of-three subtotal before Apply. It checks the original and
saved reviews, then excludes the sauce in Chat and logs only by a separate
explicit action. It also checks that a sauce-only review offers a next step,
and that explicitly logging its saved draft can keep the opted-in photo
without inventing nutrition.

For plate or chat review, both browsers must abort their pending fetch on a
manual edit, even after browser garbage collection, and discard a valid late
proposal without changing the saved draft or diary. A browser fetch abort
does not guarantee an immediate HTTP disconnect at the server.
The API tests separately require a server-observed disconnect to cancel the
provider and release the account's inference slot.

The harness checks HTTP, schema, privacy and diary behavior. It does not
measure estimate quality or qualify the beta for promotion.

`npm --prefix apps/client run test:models` uses the same mounted synthetic W5
stack, once per browser. The browser intercepts only synthetic account/model
contracts and hosted requests on loopback; candidate signing, correction
validation and Apply run through the diary API. No real GitHub account or
image is needed, and passing is not evidence of any particular entitlement.
Workflow cases check exact A → B → advisory inputs, reused signed results,
late cancellation, stale consent after photo replacement, stopping on lost
model access, and a separate Chat send. A signed Apply case checks that Chat
offers the accepted model and payer without storing a Chat preference, and
sends a text correction only after fresh consent, never the photo. Each browser gets its own disposable
diary so these extra synthetic sign-ins respect the standard limits.
