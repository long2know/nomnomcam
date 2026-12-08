# Private photo repeat suggestions

The signed-in `POST /api/v1/meals/photo-matches` compares a transient
multipart `image` to that account's explicitly kept meal photos. The CPU
encoder runs within the existing app. It has no network client and never
calls Ollama or Qwen. The result is a short list of *possible repeats* with
`mealId`, `title` and stored `diaryDate`, not a dish classifier. As with other
diary writes, the request requires the session, same-origin and CSRF headers.
The original kept JPEG is available to its owner at
`GET /api/v1/meals/{mealId}/photo`.

The search compares at most the 1,000 most recently eaten indexed meals
for this account and encoder version. It ranks unit-vector cosine similarity
and returns up to three candidates at or above a conservative initial cutoff
of 0.83, without numeric scores. `{ "candidates": [] }` means no strong
candidate in that set, not proof the dish is new. A candidate does not
establish that a recipe, portion, ingredients or nutrients are the same.
Nothing is logged or copied; confirm a new meal separately.

In the signed-in Add Meal editor, select a photo and choose **Find similar
saved meals** before analyzing. Choosing the photo does not upload it. For
[supported phone photos and animations](photo-edit-w5.md#which-still-is-selected),
the query uses the exact still previewed for analysis, not a clip or other frames. Possible
repeats show the saved photo, title and date. **Open meal** opens that confirmed
entry, and **Use again** fetches its current version and starts an unlogged draft
without copying a photo. If matching finds nothing or is unavailable, you can
still analyze the original photo or enter the meal by hand.

Only confirmed meals with explicitly kept photos get indexed. Inference
runs before the SQLite writer transaction, which writes the JPEG and
new vector together. Successful replacement invalidates the previous vector
even if the encoder could not
index the replacement. Photos kept on an older build or during an outage
are not scanned automatically; explicit reattachment while the encoder is
available indexes them. A different encoder/preprocessing version doesn't
query old vectors. The embedding uses 1,536 bytes per indexed photo plus
SQLite overhead. Query input and features never enter the database.
Treat the derived features as private diary data and apply the same
[backup and deletion policy](operations.md#cold-backup-deletion-ledger-and-restore).

## Artifact, preprocessing, and failure modes

- **DINOv2-small**, official [Meta/Hugging Face model](https://huggingface.co/facebook/dinov2-small/tree/ed25f3a31f01632728cabb09d1542f84ab7b0056).
  The [upstream repository](https://github.com/facebookresearch/dinov2/blob/81b2b6419385a321287de91e00282ef7cbd26f94/README.md#license)
  explicitly licenses the published weights under Apache-2.0. The pinned
  [Xenova conversion](https://huggingface.co/Xenova/dinov2-small/tree/c2bb04a51fab207c420665f1946016107bffc701)
  names the official Meta base and ONNX conversion in its model card; its
  config identifies `Dinov2Model`, 12 layers, 384 hidden features and 14-pixel
  patches. It is an INT8 derivative, not a second training run, and its card
  does not add a separate license identifier. The app ships the exact bytes
  with the original Apache-2.0 license and a conversion notice.
- Exact ONNX source: [`model_quantized.onnx`](https://huggingface.co/Xenova/dinov2-small/resolve/c2bb04a51fab207c420665f1946016107bffc701/onnx/model_quantized.onnx).
  SHA-256 `3afdc8bc63b50558d6e5770f5b799bb82455c2311183a2de43803f343a29d917`,
  24,451,943 bytes (23.3 MiB), checked at build/publish and first use.
  **Microsoft.ML.OnnxRuntime 1.24.4 CPU**, MIT, is locked; its license and
  third-party notices are included. Linux x64 `libonnxruntime.so` is about
  21.1 MiB. The binary and notices are outside `wwwroot`.
- The [pinned reference preprocessor](https://huggingface.co/facebook/dinov2-small/resolve/ed25f3a31f01632728cabb09d1542f84ab7b0056/preprocessor_config.json)
  specifies RGB, shortest edge 256, a 224×224 center crop, rescale by 1/255,
  mean `[0.485, 0.456, 0.406]` and standard deviation `[0.229, 0.224, 0.225]`.
  The app starts with its sanitized JPEG and uses Skia bicubic sampling; it
  is not pixel-identical to Pillow. The graph takes float32 `pixel_values`
  `[1,3,224,224]` and returned float32 `last_hidden_state` `[1,257,384]` in
  the runtime smoke. The server checks dimensions and L2-normalizes the
  first, final-layer `[CLS]` token. This graph has no separate pooler output.
- Lazy model initialization requires no network; a missing, invalid or
  unloadable asset does not prevent app startup or photo keeping. Restart
  after repairing the installed package. The app allows one inference
  at a time with at most two waiting, default two CPU threads (1–4) and a
  five-second budget (1–15 seconds) for queueing/preprocessing/inference.
  ONNX Run cancellation is cooperative; the initial native session setup
  can't be interrupted. Set `NomNomCam__PhotoMatch__Enabled=false` to turn
  it off, or tune `NomNomCam__PhotoMatch__CpuThreads` and
  `NomNomCam__PhotoMatch__TimeoutSeconds`. Disabled, busy, timed out or
  unavailable matching is a `503 photo_matches_unavailable` problem; the
  diary and saved photos still work. Analyze as new or log manually.

The final container build runs `dotnet NomNomCam.Api.dll --photo-encoder-probe`
as the runtime user, checking repeatable, finite unit vectors and distinct
features for different JPEGs. This exact probe passed on a local Linux x64
Release publish. The Docker gate remains for a host with a running daemon.
It is independent of application startup, credentials and data storage.

## Small public calibration set

Run `dotnet restore NomNomCam.slnx --locked-mode` then
`python3 tools/photo-match/benchmark.py` from the repository root with FFmpeg
installed. The [manifest](../tools/photo-match/manifest.json) records original
public links, attribution/licenses, GCS object generations and SHA-256
hashes. It uses six Nutrition5k overhead photos and frame 30 (zero-based)
from side camera A of each corresponding plate (CC BY 4.0; decoded to PNG),
plus Commons photos of separately prepared pasta dishes taken by different
photographers at different times. Inputs go through the same JPEG sanitation
and feature extractor as the endpoint. The script downloads the pinned
sources to a local working directory and removes them on exit; photos and
features are not retained, committed, or uploaded. The regular CI smoke
does not fetch public photos.

Each query faced an eight-photo gallery. Wrong candidates included other
egg, pizza, and cauliflower/arugula plates, and visually similar carbonara
and cacio e pepe. These are the observed results with FFmpeg 8.0.1 and .NET
10.0.15 on one Linux x64 AMD Ryzen 7 5800X host:

| Query and positive photo | Rank | Positive cosine | Highest wrong cosine | Suggested |
|---|---:|---:|---:|:---:|
| Eggs/cantaloupe `1563984167`, side → overhead | 1 | .911 | .492 | Yes |
| Eggs/potatoes `1562172643`, side → overhead | 1 | .811 | .501 | No |
| Pizza/salad `1566851584`, side → overhead | 1 | .802 | .525 | No |
| Pizza/cookies `1565894910`, side → overhead | 1 | .855 | .589 | Yes |
| Cauliflower/arugula `1565896745`, side → overhead | 1 | .788 | .703 | No |
| Cauliflower/grains `1563996509`, side → overhead | 1 | .717 | .563 | No |
| Carbonara 2008 → 2016, separate dishes | 1 | .839 | .776 | Yes |
| Cacio e pepe 2024 → 2016, separate dishes | 1 | .876 | .737 | Yes |

Cold encode was about 334 ms (including loading and hash verification);
warm median was about 65 ms (60–94 ms), including JPEG decoding and model
preprocessing but excluding upload sanitation and database lookup. A
separate lightweight Release process running three smoke encodes peaked
at about 141–146 MiB RSS in two runs, including the .NET runtime; this is
not incremental server memory or a throughput claim.

Four positives cleared the chosen cutoff; none of the wrong candidates did.
The cutoff was chosen on this small set, not an independent holdout. This
doesn't establish accuracy in a diary, for different plating or lighting,
or with harder lookalikes. Training overlap is unknown. Expect missed
repeats and possible false suggestions. Keep an explicit “Analyze as new”
choice and never imply reuse is a nutrition measurement.
