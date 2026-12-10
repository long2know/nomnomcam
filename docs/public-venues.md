# Offline public restaurant venues

The notebook includes a regional snapshot, not a live restaurant guide.
It contains **1,391** mapped restaurants, cafés and fast-food venues around
Kent and Renton, Washington. **204** have `addr:city=Kent`; **208** have
`addr:city=Renton`. Parts of neighboring cities are included. The extraction
rectangle is **47.25–47.58° N, 122.45–122.00° W**; neither its edges nor
search results describe municipal boundaries. A missing place may be untagged,
outside the region, renamed or newer than the snapshot.

The signed-in `POST /api/v1/venues/search` accepts either a typed `area`
(indexed city or tagged ZIP, optionally followed by `WA` or `Washington`)
or a single `point` explicitly chosen from the original photo. `name` narrows
either search. For example, `{"area":"Renton WA","name":"Red Robin"}` finds
the public Renton listing `osm:way:222980659`; Kent has a **different** listing
`osm:way:396483301`. These records say nothing about where a meal was eaten.
The [separate published menu dataset](restaurant-catalog.md) has **no Red
Robin entries**. Never invent a menu match or listed serving from a venue.

* Point search returns up to twelve restaurants within **5 km**, ordered by
  geographic distance then stable place ID. The displayed distance is an
  **upper 100 m bucket**, at least 100 m, not a route or an exact distance.
  A public pin comes from an OSM POI node (`osm_node`) or the approximate
  bounding-box center of a closed mapped venue outline (`osm_way_bounds_center`),
  **not** an entrance, capture location or inferred visit.
  On **Near this photo** results only, **Show local pins** also draws a coarse
  photo-area marker from the current in-tab attachment. No coordinate is
  printed or requested to draw it. Typed-area results have no capture marker.
* Typed areas are not geocoded and have no distance. A known area without
  matching names returns `no_match`; an unindexed area or point outside the
  rectangle returns `outside_coverage`. A missing/broken directory is `503
  venue_catalog_unavailable`, not a successful empty search.
* No model, map tiles, public geocoder, device location or external network
  service is involved. No point appears in a URL, response as a search marker,
  log, draft, meal, retained photo or search history. Do not send search
  request bodies to analytics or enable body logging at a reverse proxy.
* **Choose this branch** fills the restaurant and locality in Meal details.
  The picker hides the matches and pins; **Change branch** reopens the search.
  On an ordinary draft this is a local text edit, not a save or a verified
  venue link. With a working photo or Chat proposal, the fields show the
  pending details; **Apply to draft** accepts them with the proposed foods.
  Dismissing a venue preview leaves the saved draft unchanged.
* `POST /api/v1/drafts/{draftId}/venue` accepts the current `baseRevision`,
  optional unchanged `sourceProposal` and a looked-up `placeId` (or `null`
  to clear). An ID not in the local directory is rejected. A selection that
  does not match the user's stated city/ZIP is rejected, not silently moved.
  With `useVenueDetails: true`, a selection also copies the resolved catalog
  label and locality into the signed meal details. By default only the link
  changes; clearing a link always preserves the text.
  Read the returned signed preview, then PATCH the exact document/token only
  on **Apply**. The diary retains only the selected public ID/label/locality
  and separately stated meal details—not the public pin/address, capture point
  or advisory distance. Confirmation is still separate. A repeat draft does
  not presume the previous visit.

## Attribution and reproducibility

**© [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).**
The [machine-readable subset, source manifest and notice](../src/NomNomCam.Core/Diary/PublicVenues/)
are distributed separately under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
They ship as `PublicVenues/` beside the server; neither the full input nor
an importer runs or downloads anything at notebook startup. Display the
attribution with results and any local pin view.

Source: [Geofabrik's public Washington extract](https://download.geofabrik.de/north-america/us/washington/index.html),
**2026-01-01 annual archive**, 346,020,161 bytes. The public PBF omits
contributor names/IDs and changeset IDs. The importer takes only named
`amenity=restaurant|cafe|fast_food` nodes or complete closed ways with an
explicit `addr:city`, omitting private/restricted or inactive venues. Postal
codes and house/street fields are included only if tagged; no surrounding
building's address is inferred. Contacts, contributor information, relation
geometries and all other tags are excluded. There are 764 nodes and 627 ways;
the public positions are rounded to five decimal places. Different OSM
elements are not asserted to represent the same business.

From the repository root (Python 3.11+; `osmium` is an **import-only** dependency):

```sh
mkdir -p .venue-build
python3 -m venv .venue-build/venv
.venue-build/venv/bin/pip install 'osmium==4.3.2'
.venue-build/venv/bin/python -B tools/test_generate_public_venues.py
curl -fL -o .venue-build/washington-260101.osm.pbf \
  https://download.geofabrik.de/north-america/us/washington/washington-260101.osm.pbf
.venue-build/venv/bin/python tools/generate-public-venues.py \
  .venue-build/washington-260101.osm.pbf --check
# Omit --check to regenerate venues.tsv. Do not commit .venue-build or the PBF.
```

The importer verifies input SHA-256
`dd05e4c79dce7dd9a974e8e560eff2661db8950bf478e553fa23e791349fa4b3`
before extracting. The publisher's `.md5` is `b93d51125d81f5040754fab3d3605e9e`.
The 130,244-byte TSV has SHA-256
`dd0f0997b83c854d67fa3b5d314f71c20c98cac5c327e73919a6e8faf5bf2f2b`.

**Refresh or build another region:** choose a verified dated public OSM
extract encompassing the desired rectangle. Copy `region.json`; set the
source URL/date/checksums, honest coverage label, bounds and optional state
suffixes. Run the same command with `--manifest your-region.json --output
your-venues.tsv`. Inspect names, city/ZIP coverage, access filtering and pin
geometry; compare a second `--check` run. Replace `region.json` and `venues.tsv`
together, preserve the ODbL notice, update the documented coverage/hash and
rebuild. Keep each directory to at most 20,000 qualifying records. A refresh
doesn't rewrite a previously confirmed snapshot or legitimize a removed ID
for a new selection.
