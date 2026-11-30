# selfmaps — self-hosted static map image generator

If you've ever wired a "static map" thumbnail into a product — an order
confirmation page, a listing card, a PDF export — you've probably reached
for Mapbox's or Google's Static Images API. It's a good API: hand it a
center point, a zoom level, maybe a pin, and get back a PNG. But it also
means every thumbnail render is a billed API call to someone else's
servers, against someone else's rate limits, using someone else's map data
license.

selfmaps is that same API, running on your own infrastructure. It's a
Dockerized REST service that renders PNG map images from OpenStreetMap-
derived vector tiles, using MapLibre Native for server-side rendering on
the CPU (via Mesa llvmpipe — no browser, no headless Chrome, no GPU
required). Everything in the stack is open source and the map data is
OpenStreetMap, so there's no commercial map service anywhere in the
request path.

A few things make up the stack:

- **Renderer:** [@maplibre/maplibre-gl-native](https://github.com/maplibre/maplibre-native) (Node 22 + TypeScript)
- **Tiles:** OpenMapTiles-schema vector tiles, in one of two modes (more on this below)
- **Fonts:** bundled KlokanTech Noto Sans SDF glyphs (OFL) — labels render even with no internet access
- **Compositing:** sharp handles PNG encoding, the attribution overlay, and marker rasterization

## What it renders

The plainest possible request is just a center point and a zoom level, and
it looks exactly like you'd expect a slippy-map screenshot to look:

![Plain map centered on San Francisco](docs/images/plain.png)

```bash
curl -o plain.png "http://localhost:8080/static/-122.4194,37.7749,12/800x500"
```

Markers stack on top of that base render, positioned and auto-fit so both
pins stay in frame with room to spare:

![Two colored pin markers with labels A and B](docs/images/markers.png)

```bash
curl -g -o markers.png "http://localhost:8080/static/pin-l-A+e74c3c(-122.42,37.78),pin-s-B+2980b9(-122.40,37.76)/auto/800x500?padding=60"
```

That syntax scales to as many markers as a request needs — each one is
just another comma-separated `pin-` term, still auto-fit to a single frame:

![Five markers of varying sizes, colors, and labels, auto-fit to one frame](docs/images/multi-markers.png)

```bash
curl -g -o multi-markers.png "http://localhost:8080/static/pin-l-1+e74c3c(-122.4194,37.7749),pin-m-2+2980b9(-122.45,37.76),pin-m-3+27ae60(-122.39,37.79),pin-s+f39c12(-122.41,37.735),pin-s+8e44ad(-122.43,37.80)/auto/800x550?padding=50"
```

If the built-in pin style doesn't fit your brand, swap in any hosted image
with `url-` instead — here it's Leaflet's default marker icon, fetched and
composited in place of the built-in SVG pin:

![Custom marker icon fetched from a URL](docs/images/custom-icon.png)

```bash
curl -g -o custom-icon.png "http://localhost:8080/static/url-https%3A%2F%2Funpkg.com%2Fleaflet%401.9.4%2Fdist%2Fimages%2Fmarker-icon.png(-122.4194,37.7749)/-122.4194,37.7749,16/500x400"
```

Overlays aren't limited to points. An encoded polyline draws a route across
the base map the same way a directions API response would:

![Encoded polyline route across northern California](docs/images/route.png)

```bash
curl -g -o route.png "http://localhost:8080/static/path-5+f44-0.7(_p~iF~ps|U_ulLnnqC_mqNvxq%60@)/auto/800x500?padding=80"
```

and a closed path with a fill color renders as a shaded polygon, useful for
highlighting a region rather than a line:

![Filled polygon overlay](docs/images/polygon.png)

```bash
curl -g -o polygon.png "http://localhost:8080/static/path-3+0a0-1+0a0-0.3(}~kvHmzrr@bA{K\`Ce@nApAhDC|DoIzCy@hA}@dDsGzAaJzBuLrERvD)/auto/700x550"
```

GeoJSON input works the same way, including
[simplestyle-spec](https://github.com/mapbox/simplestyle-spec) properties
like `marker-color` and `marker-symbol`, so a GeoJSON `Feature` can be
handed straight to the service without translating it into the pin
mini-syntax first:

![GeoJSON Point rendered as a large labeled pin](docs/images/geojson.png)

```bash
curl -g -o geojson.png "http://localhost:8080/static/geojson(%7B%22type%22%3A%22Feature%22%2C%22geometry%22%3A%7B%22type%22%3A%22Point%22%2C%22coordinates%22%3A%5B-73.99%2C40.73%5D%7D%2C%22properties%22%3A%7B%22marker-color%22%3A%22%23e74c3c%22%2C%22marker-size%22%3A%22large%22%2C%22marker-symbol%22%3A%22B%22%7D%7D)/auto/700x500"
```

## Map styles

The map's look is a separate concern from the overlay logic — swapping
styles doesn't touch how markers, paths, or GeoJSON are drawn, only the
colors and fonts of the base map underneath them. Three styles ship in
`styles/`, selected with the `STYLE` env var:

- `basic` (default) — the neutral, muted palette shown in every render
  above
- `dark` — a dark background for dashboards, night-mode UIs, or any product
  surface that's already dark themed
- `alt` — a brighter, higher-contrast colorway with saturated blue water
  and orange/amber roads, closer to what a lot of consumer mapping apps
  default to

```bash
docker compose run --rm -e STYLE=dark -p 8080:8080 api
```

![Dark style](docs/images/dark.png)

```bash
docker compose run --rm -e STYLE=alt -p 8080:8080 api
```

![Alt colorway with saturated water and roads](docs/images/alt.png)

Rolling your own is just another JSON file in `styles/` — see
"Configuring the service" below for the two constraints a custom style
needs to satisfy (source name, glyph URL).

## Getting started

The fastest path to a rendered map uses the public OpenFreeMap tile
endpoint — no API key, no data to download, no self-hosted tile store. This
is "Mode A," and it's the default.

```bash
docker compose up -d --build
curl -o map.png "http://localhost:8080/static/-122.4194,37.7749,12/600x400"
```

That's a full request/response round trip: a running container, a real PNG
of San Francisco at zoom 12, written to `map.png`.

## Two ways to serve tiles

Under the hood, selfmaps decides how to fetch vector tiles based on a
single environment variable, `TILES_URL`. If it points at an `mbtiles://`
file, you're in **Mode B** — fully self-hosted, no network access needed at
render time. Anything else (an `https://` TileJSON endpoint) puts you in
**Mode A** — the quick-start above.

Mode B trades a little setup time for total independence from any external
tile provider. Tile storage is a single SQLite file
(`./data/tiles.mbtiles`) built with [Planetiler](https://github.com/onthegomap/planetiler)
from a raw OpenStreetMap extract — no PostGIS database to operate, no
running tile server, just a file on disk.

```bash
# 1. Build vector tiles from an OSM extract (Geofabrik area slug).
#    monaco takes seconds; countries take minutes-to-hours and more RAM.
AREA=monaco docker compose -f docker-compose.selfhosted.yml run --rm ingest

# 2. Start the API against the local tiles (no internet needed at render time)
docker compose -f docker-compose.selfhosted.yml up -d --build api

curl -o map.png "http://localhost:8080/static/7.4246,43.7384,14/600x400@2x"
```

You're not limited to what you build yourself, either — any
OpenMapTiles-schema `.mbtiles` file will work, including downloads from
[OpenMapTiles](https://data.maptiler.com/downloads/planet/) if the
licensing terms fit your use case.

Whichever mode is active, `/health` will tell you:

```bash
curl http://localhost:8080/health
# {"status":"ok","mode":"remote tiles"}            Mode A
# {"status":"ok","mode":"self-hosted (mbtiles)"}   Mode B
```

Check this first when debugging blank or unexpected renders — a healthy
server pointed at the wrong mode (or an mbtiles extract that just doesn't
cover the area you asked for) will happily return a blank image instead of
an error.

## The static image API

This section is the short tour. The complete reference — every overlay
option, query parameter, error code and config variable, plus how to run the
container on its own — is in [docs/API.md](docs/API.md).

```
GET /static/{overlays}/{position}/{width}x{height}[@2x][?padding=N&before_layer=ID&attribution=false]
GET /static/{position}/{width}x{height}[@2x]
```

The same requests also work at the Mapbox Static Images API path, so
existing Mapbox client code needs only the hostname changed (`access_token`
is accepted and ignored):

```
GET /styles/v1/{username}/{style_id}/static/{overlays}/{position}/{width}x{height}[@2x]
```

On that route the style is picked per request: `mapbox/dark-v11` renders the
`dark` style, `mapbox/streets-v12` renders `alt`, `mapbox/light-v11` renders
`basic`, a style id matching a file in `styles/` uses that file, and anything
else falls back to the default `STYLE`. `STYLE_ALIASES` adds your own
mappings. See the [compatibility table](docs/API.md#mapbox-static-images-compatibility)
for what is and isn't supported.

The **position** segment is the most flexible part of the URL. It accepts
three forms:

| Form | Meaning |
|---|---|
| `lon,lat,zoom[,bearing[,pitch]]` | An explicit camera |
| `auto` | Fit the camera to whatever overlays are present |
| `[minLon,minLat,maxLon,maxLat]` | Fit the camera to an explicit bounding box |

**Size** is `600x400` for a standard render or `600x400@2x` for retina —
double the pixel density, same logical dimensions. There's a ceiling on
both width and height, `MAX_DIM` (2048 by default), to keep any one request
from monopolizing a renderer.

**Overlays** are a comma-separated list, drawn in the order given, and
always drawn above the base map's labels — the same layering behavior the
Mapbox API uses. Four overlay types are supported, using the same
mini-syntax:

| Overlay | Example |
|---|---|
| Pin marker | `pin-s(-74,40.7)` · `pin-l+f00(-74,40.7)` · `pin-m-A+00f(-74,40.7)` · `pin-l-airport+f00(-74,40.7)` (sizes s/m/l, label ≤2 chars or a [Maki icon](https://labs.mapbox.com/maki-icons/) name, hex color) |
| Custom icon | `url-https%3A%2F%2Fexample.com%2Ficon.png(-74,40.7)` |
| Path (encoded polyline) | `path-5+f44-0.8(%7DihxE...)` → `path-{width}+{stroke}-{strokeOpacity}+{fill}-{fillOpacity}(polyline5)` |
| GeoJSON | `geojson(%7B%22type%22...%7D)` — supports simplestyle-spec: `stroke`, `stroke-width`, `stroke-opacity`, `fill`, `fill-opacity`, `marker-color`, `marker-size`, `marker-symbol` |

Two query parameters shape how overlays sit in the frame. `padding` sets the
margin used by `auto` and bounding-box positions and takes one to four
CSS-style values (`padding=40,40,40,320` leaves room for a panel on the
left). `before_layer` draws overlays beneath a named style layer instead of
on top, e.g. `before_layer=road-name` to keep street labels above a route.

`pin_style=classic` (or `PIN_STYLE=classic` for the whole server) swaps the
flat teardrop pin for a round-headed one that is red by default:

![Pins in the classic style](docs/images/pin-classic.png)

A note on curl: URLs containing `[ ] { }` — bounding-box positions, encoded
polylines, raw GeoJSON — need `curl -g` (globoff), or curl will mangle them
before they ever reach the server.

Here's the API in practice, end to end:

```bash
# Center + zoom
curl -g -o 1.png "http://localhost:8080/static/-122.4194,37.7749,12/600x400"

# Bearing 45°, pitch 60°, retina
curl -g -o 2.png "http://localhost:8080/static/-122.4194,37.7749,15,45,60/800x600@2x"

# Markers with colors + labels, auto-fit
curl -g -o 3.png "http://localhost:8080/static/pin-l-A+e74c3c(-122.42,37.78),pin-s-B+2980b9(-122.40,37.76)/auto/600x400"

# Custom icon marker (URL percent-encoded)
curl -g -o 4.png "http://localhost:8080/static/url-https%3A%2F%2Fexample.com%2Ficon.png(-122.42,37.78)/auto/400x300"

# Route polyline (encoded), auto-fit with padding
curl -g -o 5.png "http://localhost:8080/static/path-5+f44-0.7(_p~iF~ps|U_ulLnnqC_mqNvxq%60@)/auto/600x400?padding=80"

# Filled polygon
curl -g -o 6.png "http://localhost:8080/static/path-3+0a0-1+0a0-0.3(}~kvHmzrr@bA{K\`Ce@nApAhDC|DoIzCy@hA}@dDsGzAaJzBuLrERvD)/auto/500x400"

# GeoJSON with simplestyle (large red pin labeled "B")
curl -g -o 7.png "http://localhost:8080/static/geojson(%7B%22type%22%3A%22Feature%22%2C%22geometry%22%3A%7B%22type%22%3A%22Point%22%2C%22coordinates%22%3A%5B-73.99%2C40.73%5D%7D%2C%22properties%22%3A%7B%22marker-color%22%3A%22%23e74c3c%22%2C%22marker-size%22%3A%22large%22%2C%22marker-symbol%22%3A%22B%22%7D%7D)/auto/400x300"

# Bounding box
curl -g -o 8.png "http://localhost:8080/static/[-122.51,37.70,-122.35,37.83]/600x400"

# Mapbox-style URL, dark style, pins with Maki icons
curl -g -o 9.png "http://localhost:8080/styles/v1/mapbox/dark-v11/static/pin-l-airport+e74c3c(-122.379,37.6213),pin-l-harbor+2980b9(-122.3937,37.7955)/auto/700x450?access_token=unused"
```

## Testing your setup

There's an automated test suite (see below), but when you're poking at a
running server by hand, curl remains the fastest feedback loop. Start with
`/health` — as noted above, it's the single most useful diagnostic when a
render comes back looking wrong rather than erroring outright.

The error paths are worth exercising too, since they tell you a lot about
how the service will behave in front of real client code. Errors come back
as Mapbox-style JSON — `{"message": "..."}` — with an appropriate 4xx/5xx
status:

```bash
curl "http://localhost:8080/foo"                              # 404 unknown route
curl "http://localhost:8080/static/999,999,12/600x400"        # 422 coords out of range
curl "http://localhost:8080/static/-97.75,30.26,12/0x0"       # 422 bad size
curl "http://localhost:8080/static/auto/600x400"              # 422 auto needs overlays
```

For repeatable, CI-friendly verification, run the test suite instead:

```bash
npm test
```

This builds the project and runs a Node.js `node:test` suite covering the
parsing and rendering logic in isolation (position/overlay parsing, style
generation, MBTiles reads) as well as full request/response integration
tests against a small bundled Monaco tile fixture — no network access or
external services required.

## Configuring the service

Every runtime knob is an environment variable, with sensible defaults baked
into `src/config.ts`:

| Var | Default | Meaning |
|---|---|---|
| `TILES_URL` | `https://tiles.openfreemap.org/planet` | TileJSON URL (Mode A) or `mbtiles:///data/tiles.mbtiles` (Mode B) |
| `PORT` | `8080` | HTTP port |
| `POOL_SIZE` | `4` | Renders running at once, and native map renderers kept alive |
| `MAX_QUEUE` | `64` | Requests allowed to wait for a renderer; more get a `503` (`0` = never queue) |
| `QUEUE_TIMEOUT_MS` | `30000` | Longest a request waits in that queue before a `503` |
| `CACHE_MAX_MB` | `64` | Memory budget of the remote tile cache (`0` = no cache) |
| `MAP_MAX_RENDERS` | `0` | Discard a renderer after this many renders to free its memory (`0` = never) |
| `MAX_DIM` | `2048` | Max width/height (CSS px) |
| `MAX_PIXELS` | `0` | Max output pixels, width × height × ratio² (`0` = only `MAX_DIM`) |
| `ALLOW_REMOTE_ICONS` | `true` | Allow `url-` marker icons (SSRF surface — disable on untrusted input) |
| `ATTRIBUTION` | `© OpenStreetMap contributors` | Bottom-right credit; empty disables |
| `STYLE` | `basic` | Default style name in `styles/` (ships with `basic`, `dark`, `alt`) |
| `PIN_STYLE` | `default` | Pin marker look: `default` or `classic` (per request: `?pin_style=`) |
| `STYLE_ALIASES` | empty | Mapbox-route style mappings, e.g. `mapbox/streets-v12=alt,acme/brand=dark` |
| `MAX_MARKERS` | `100` | Max markers per request |
| `MAX_GEOJSON_BYTES` | `262144` | Max decoded size of one GeoJSON overlay |
| `FETCH_TIMEOUT_MS` | `15000` | Timeout for tile and icon downloads |

### Running lean

By default the service trades memory for speed: it keeps renderers and tiles
around, and memory settles wherever the workload pushes it (around 900 MB in
our soak test). If you would rather have a small, fixed footprint, the lean
override runs one render at a time with a short queue, no tile cache and a
fresh renderer per request, inside a 512 MB container limit:

```bash
docker compose -f docker-compose.yml -f docker-compose.lean.yml up -d --build
```

Requests beyond the queue get a `503` with `Retry-After` instead of piling
up. Renders take roughly twice as long. The numbers and the reasoning are in
[docs/API.md](docs/API.md#running-lean).

If you want to bring your own map style, drop any OpenMapTiles-schema
MapLibre style JSON into `styles/`, keep its vector source named
`openmaptiles`, point glyphs at `local://fonts/{fontstack}/{range}.pbf`, and
set `STYLE=<name>`.

## Licensing

- **Map data:** © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright) — keep attribution on.
- **OpenFreeMap public endpoint:** free for any use, no key required; for production SLAs, self-host instead (Mode B).
- **Fonts:** Noto Sans (SIL OFL).
- **Marker icons:** [Maki](https://github.com/mapbox/maki) (CC0).
- **Code:** MIT — see [LICENSE](LICENSE).
