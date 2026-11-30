# selfmaps API reference

selfmaps is a single HTTP service that returns PNG map images. This page is
the complete reference for running it as a standalone container and calling
it from your own code.

- [Running the container](#running-the-container)
- [Endpoints](#endpoints)
- [Request format](#request-format)
  - [Position](#position)
  - [Size](#size)
  - [Overlays](#overlays)
  - [Query parameters](#query-parameters)
- [Responses and errors](#responses-and-errors)
- [Mapbox Static Images compatibility](#mapbox-static-images-compatibility)
- [Configuration](#configuration)
- [Limits and security notes](#limits-and-security-notes)

## Running the container

The image is built from this repository; there is no published image yet.

```bash
docker build -t selfmaps .

# Mode A: hosted OpenStreetMap vector tiles (OpenFreeMap). Nothing to download.
docker run -d --name selfmaps -p 8080:8080 selfmaps

# Mode B: your own MBTiles file, no network needed at render time.
docker run -d --name selfmaps -p 8080:8080 \
  -v "$PWD/data:/data:ro" \
  -e TILES_URL=mbtiles:///data/tiles.mbtiles \
  selfmaps
```

`docker compose up -d --build` does the same as the Mode A command, and
`docker-compose.selfhosted.yml` covers Mode B including building the tiles.
The container listens on port 8080, runs as a non-root user, needs no GPU,
and keeps no state: scale it by running more replicas behind a load balancer.

Check it is up, and which tile mode it is in:

```bash
curl http://localhost:8080/health
# {"status":"ok","mode":"remote tiles", ...}            Mode A
# {"status":"ok","mode":"self-hosted (mbtiles)", ...}   Mode B
```

Running outside Docker is possible but not packaged. The MapLibre Native
binary targets Ubuntu 24.04 and needs Mesa GL libraries, an X display (Xvfb),
and the glyph files in `fonts/`; the `Dockerfile` and `docker-entrypoint.sh`
are the reference for that setup.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /health` | Liveness check, tile mode and live load figures (see [Running lean](#running-lean)) |
| `GET /static/{overlays}/{position}/{size}` | Render a map with overlays |
| `GET /static/{position}/{size}` | Render a map without overlays |
| `GET /styles/v1/{username}/{style_id}/static/{overlays}/{position}/{size}` | Same, at the Mapbox Static Images path, with the style chosen per request |
| `GET /styles/v1/{username}/{style_id}/static/{position}/{size}` | Same, without overlays |

Everything after `/static/` is identical on both routes. The `/static` route
always uses the default style (`STYLE`); the `/styles/v1` route picks a style
from the URL (see [style mapping](#style-mapping)).

## Request format

```
/static/{overlays}/{position}/{width}x{height}[@2x]?padding=..&before_layer=..&attribution=..
```

### Position

| Form | Meaning |
|---|---|
| `{lon},{lat},{zoom}` | Explicit center and zoom |
| `{lon},{lat},{zoom},{bearing}` | Plus rotation in degrees (wraps into 0-360) |
| `{lon},{lat},{zoom},{bearing},{pitch}` | Plus tilt in degrees (clamped to 0-60) |
| `auto` | Fit the camera to the overlays (requires at least one) |
| `[{minLon},{minLat},{maxLon},{maxLat}]` | Fit the camera to a bounding box |

Coordinates are longitude first. Longitude must be within -180..180 and
latitude within -85.0511..85.0511. Zoom is clamped to 0-22 and uses 512px
tiles, the same scale as Mapbox GL and MapLibre (one level lower than the
256px zoom used by Google Maps and Leaflet). `auto` and bounding boxes never
zoom in past 18, and a single point fits at zoom 14.

### Size

`{width}x{height}` in CSS pixels, each from 1 to `MAX_DIM` (2048 by default).
Append `@2x` for a retina image with twice the pixel dimensions and the same
geographic extent, so `600x400@2x` returns a 1200x800 PNG.

### Overlays

A comma-separated list. Overlays are drawn in the order given: paths and
GeoJSON shapes first, then all markers on top. By default they sit above every
base map layer, labels included.

| Overlay | Syntax |
|---|---|
| Pin marker | `pin-{size}[-{label}][+{color}]({lon},{lat})` |
| Custom icon | `url-{encoded image URL}({lon},{lat})` |
| Path | `path[-{width}][+{stroke}[-{strokeOpacity}]][+{fill}[-{fillOpacity}]]({encoded polyline})` |
| GeoJSON | `geojson({URL-encoded GeoJSON})` |

**Pin markers**

- `size` is `s`, `m` or `l`.
- `label` is one or two characters (letters are uppercased), or the name of a
  [Maki icon](https://labs.mapbox.com/maki-icons/) such as `bus`, `cafe`,
  `airport` or `harbor`. A longer label that is not a Maki icon is cut to its
  first two characters.
- `color` is a 3- or 6-digit hex color without `#`. The default is gray
  (`7e7e7e`), or red (`ea4335`) with the `classic` pin style.
- The pin tip sits on the coordinate.

```
pin-s(-74,40.7)
pin-l-a+e74c3c(-74,40.7)
pin-m-42+2980b9(-74,40.7)
pin-l-airport+e74c3c(-122.379,37.6213)
```

![Pins with Maki icons](images/maki.png)

Pins come in two looks, chosen with the `pin_style` query parameter or the
`PIN_STYLE` setting. `default` is a flat teardrop with a white outline.
`classic` is a round-headed pin that tapers to a fine point, outlined and
dotted in a darker shade of its own color. Sizes, labels, icons and colors
work the same in both.

![The same pins in the classic style](images/pin-classic.png)

**Custom icons** fetch a PNG, JPEG, WebP or SVG over http(s) and center it on
the coordinate. The URL must be percent-encoded. Images above 2 MB are
rejected and anything larger than 256px on a side is scaled down. Disable
this overlay with `ALLOW_REMOTE_ICONS=false` if untrusted users can build
URLs.

```
url-https%3A%2F%2Fexample.com%2Ficon.png(-74,40.7)
```

**Paths** take a [Google encoded polyline](https://developers.google.com/maps/documentation/utilities/polylinealgorithm)
at precision 5, percent-encoded. Defaults: width 5, stroke `3887be`, stroke
opacity 1, no fill. Giving a fill color turns the path into a polygon (closed
automatically) with a default fill opacity of 0.33. Width is capped at 50 and
a path may hold at most 25,000 points.

```
path-5+f44-0.8(%7DihxE...)                  red line, 80% opaque
path-3+0a0-1+0a0-0.3(%7D~kvH...)            green outline with a 30% fill
```

**GeoJSON** accepts a `FeatureCollection`, a `Feature` or a bare geometry,
percent-encoded, up to `MAX_GEOJSON_BYTES` (256 KB). Styling follows
[simplestyle-spec](https://github.com/mapbox/simplestyle-spec) properties on
each feature:

| Geometry | Properties (default) |
|---|---|
| Line, polygon outline | `stroke` (`#3887be`), `stroke-width` (2), `stroke-opacity` (1) |
| Polygon | `fill` (`#3887be`), `fill-opacity` (0.33) |
| Point (drawn as a pin) | `marker-color` (gray), `marker-size` (`small`, `medium`, `large`), `marker-symbol` (label or Maki icon name) |

**Encoding.** Percent-encode anything that is not URL-safe: the icon URL, the
polyline and the GeoJSON. The structural characters `(`, `)`, `,` and `+` may
be sent literally or percent-encoded, so passing a whole overlay string
through `encodeURIComponent` works. With curl, add `-g` so it does not
interpret `[ ] { }`.

### Query parameters

| Parameter | Default | Meaning |
|---|---|---|
| `padding` | `64` | Minimum space in pixels between the fitted content and the image edge. Only used with `auto` and bounding-box positions. Takes 1 to 4 comma-separated values like CSS: `all`, `vertical,horizontal`, `top,horizontal,bottom`, or `top,right,bottom,left`. Padding too large for the image is scaled down. |
| `before_layer` | none | Id of a base style layer; overlays are drawn directly below it instead of on top (for example `before_layer=road-name` keeps labels above a route). An id that is not in the style is ignored. |
| `pin_style` | `PIN_STYLE` | Look of `pin-` markers and GeoJSON points for this request: `default` or `classic`. Any other value is a 422. |
| `attribution` | `true` | `false` removes the bottom-right attribution text. OpenStreetMap's license requires attribution somewhere near the map. |

Unknown parameters, including Mapbox's `access_token` and `logo`, are ignored.

Uneven padding is how you keep content clear of a UI element drawn over the
map, here a 320px panel on the left (`padding=40,40,40,320`):

![Two pins fitted into the right-hand part of the image](images/padding.png)

Layer ids usable with `before_layer` in the bundled styles, bottom to top:
`background`, `landcover-wood`, `landcover-grass`, `landcover-sand`,
`landuse-residential`, `park`, `water`, `waterway`, `aeroway-runway`,
`building`, `road-path`, `road-minor-casing`, `road-minor`,
`road-secondary-casing`, `road-secondary`, `road-primary-casing`,
`road-primary`, `road-motorway-casing`, `road-motorway`, `railway`,
`boundary-state`, `boundary-country`, `water-name`, `road-name`,
`place-village`, `place-town`, `place-city`, `place-country`.

## Responses and errors

A successful request returns `200` with:

| Header | Value |
|---|---|
| `Content-Type` | `image/png` |
| `Cache-Control` | `public, max-age=3600` |
| `Access-Control-Allow-Origin` | `*` |

The output is always PNG. Errors return JSON in the Mapbox shape,
`{"message": "..."}`:

| Status | When |
|---|---|
| `403` | A `url-` icon was requested while `ALLOW_REMOTE_ICONS=false` |
| `404` | Unknown route, or the path does not have a position and a size |
| `422` | Image over `MAX_PIXELS`, invalid size, position, padding, pin style, overlay syntax, coordinates out of range, malformed percent-encoding, `auto` without overlays, too many markers, oversized GeoJSON, or an icon that could not be fetched |
| `500` | Rendering failed, for example the tile source is unreachable |
| `503` | The server is at capacity: every renderer is busy and the wait queue is full, or the request waited longer than `QUEUE_TIMEOUT_MS`. Sent with `Retry-After: 5`; the request did no work and is safe to retry |

A request for an area your tiles do not cover is not an error: it returns a
valid, mostly empty image. Check `/health` and the extent of your MBTiles
file when that happens.

## Mapbox Static Images compatibility

Requests written for the
[Mapbox Static Images API](https://docs.mapbox.com/api/maps/static-images/)
work after swapping the host:

```
https://api.mapbox.com/styles/v1/mapbox/streets-v12/static/pin-s-a+f00(-74,40.7)/auto/600x400@2x?access_token=pk...
http://localhost:8080/styles/v1/mapbox/streets-v12/static/pin-s-a+f00(-74,40.7)/auto/600x400@2x?access_token=pk...
```

| Mapbox feature | Status |
|---|---|
| `/styles/v1/{username}/{style_id}/static/...` path | Supported |
| `{lon},{lat},{zoom},{bearing},{pitch}`, `auto`, bounding box | Supported, same zoom scale |
| `{width}x{height}` and `@2x` | Supported, up to 2048px rather than 1280px |
| `pin-s` / `pin-l` markers with label, number or Maki icon | Supported, plus an extra `pin-m` size |
| `url-` custom markers | Supported |
| `path-` overlays | Supported |
| `geojson()` overlays with simplestyle | Supported |
| `padding` (1 to 4 values) | Supported; the default is 64px |
| `before_layer` | Supported for layer ids of the local style; other ids are ignored |
| `attribution=false` | Supported |
| `access_token`, `logo` | Accepted and ignored |
| `{username}/{style_id}` styles | Mapped to a local style, see below |
| `addlayer`, `setfilter`, `layer_id` | Not supported, ignored |
| JPEG output | Not supported, always PNG |
| Satellite imagery | Not available; satellite style ids fall back to the default style |

What cannot match is the look of the map. The base map is drawn from
OpenStreetMap data with the bundled styles, not Mapbox's styles and data, and
the pins are similar to Mapbox's but not identical.

### Style mapping

The `/styles/v1` route resolves `{username}/{style_id}` in this order:

1. An entry in `STYLE_ALIASES`, matched on `username/style_id` or on the bare
   `style_id` (case-insensitive).
2. A local style file with that name: `/styles/v1/anyone/dark/static/...`
   uses `styles/dark.json`.
3. Built-in equivalents for Mapbox's own styles, whatever the version suffix:

   | `mapbox/...` | Local style |
   |---|---|
   | `streets-v*`, `outdoors-v*`, `navigation-day-v*` | `alt` |
   | `light-v*` | `basic` |
   | `dark-v*`, `navigation-night-v*` | `dark` |

4. The default style (`STYLE`). Unknown ids never fail, they render with the
   default.

To serve your own Mapbox Studio style ids with a matching local style, add a
style file and alias it:

```bash
docker run -p 8080:8080 \
  -v "$PWD/brand.json:/app/styles/brand.json:ro" \
  -e STYLE_ALIASES="acme/cjabc123=brand,mapbox/streets-v12=basic" \
  selfmaps
```

A custom style must be a MapLibre style using the OpenMapTiles schema, keep
its vector source named `openmaptiles`, and point glyphs at
`local://fonts/{fontstack}/{range}.pbf`. The bundled fonts are
`Noto Sans Regular`, `Noto Sans Bold` and `Noto Sans Italic`.

## Configuration

All settings are environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `TILES_URL` | `https://tiles.openfreemap.org/planet` | TileJSON URL of OpenMapTiles-schema tiles (Mode A), or `mbtiles:///path/to/file.mbtiles` (Mode B) |
| `PORT` | `8080` | HTTP port |
| `STYLE` | `basic` | Default style, a file name in `styles/` (`basic`, `dark`, `alt`) |
| `PIN_STYLE` | `default` | Default pin look, `default` or `classic`; a request can override it with `pin_style` |
| `STYLE_ALIASES` | empty | Mapbox style mappings: `username/style_id=local` pairs, comma-separated |
| `POOL_SIZE` | `4` | Requests rendered at the same time, and the most native map renderers alive (1x and `@2x` share them) |
| `MAX_QUEUE` | `64` | Requests allowed to wait for a free renderer. Beyond this they get a `503`. `0` means never queue |
| `QUEUE_TIMEOUT_MS` | `30000` | Longest a request may wait in the queue before it gets a `503` |
| `CACHE_MAX_MB` | `64` | Memory budget of the remote tile cache (Mode A). `0` turns the cache off |
| `MAP_MAX_RENDERS` | `0` | Discard a renderer after this many renders so the memory it accumulated is freed. `0` keeps renderers for the life of the process |
| `MAX_DIM` | `2048` | Maximum width and height in CSS pixels |
| `MAX_PIXELS` | `0` | Maximum output pixels, counted as width × height × ratio². `0` means only `MAX_DIM` applies |
| `MAX_MARKERS` | `100` | Maximum markers per request |
| `MAX_GEOJSON_BYTES` | `262144` | Maximum decoded size of one GeoJSON overlay |
| `ALLOW_REMOTE_ICONS` | `true` | Allow `url-` markers. The self-hosted compose file sets this to `false` |
| `FETCH_TIMEOUT_MS` | `15000` | Timeout for tile and icon downloads |
| `ATTRIBUTION` | `© OpenStreetMap contributors` | Attribution text; empty disables it for every request |

## Running lean

Out of the box the service favors speed. Renderers stay warm, tiles are
cached, and memory settles wherever the workload pushes it. To run in a
small, fixed footprint instead, bound each of the things that use memory:

| Setting | Lean value | What it bounds | What it costs |
|---|---|---|---|
| `POOL_SIZE` | `1` | Renders in progress, and native maps alive | Requests are served one at a time |
| `MAX_QUEUE` | `16` | Requests held while waiting | Bursts beyond it are refused with `503` |
| `CACHE_MAX_MB` | `0` | Cached tiles | Mode A refetches the TileJSON and tiles on every render |
| `MAP_MAX_RENDERS` | `1` | Memory a renderer accumulates across renders | A renderer is created for each request |
| `MAX_PIXELS` | optional | Size of one render (a 2048x2048`@2x` image is 64 MB of raw pixels) | Large images are refused with `422` |
| container memory limit | `512m` | Everything, as a backstop | The container is killed and restarted if it is ever exceeded |

`docker-compose.lean.yml` applies these as an override on either compose file:

```bash
docker compose -f docker-compose.yml -f docker-compose.lean.yml up -d --build
```

Without compose, pass the same settings to `docker run` with
`--memory=512m -e POOL_SIZE=1 -e MAX_QUEUE=16 -e CACHE_MAX_MB=0 -e MAP_MAX_RENDERS=1 -e MALLOC_ARENA_MAX=2`.

Measured in Mode A on 300 mixed requests sent 8 at a time (one in ten at
2048x2048`@2x`):

| | Default settings | Lean settings, 512 MB limit |
|---|---|---|
| Memory after the run | about 930 MB | about 310 MB |
| Failed or refused requests | 0 | 0 |
| Small render (600x400), same view repeated | about 130 ms | about 260 ms |

Most of the memory belongs to native code (MapLibre Native, the software GL
renderer, the PNG encoder), which the process cannot cap from the inside.
The settings bound it by design and the container limit is the guarantee, so
keep `restart: unless-stopped` (both compose files set it). Memory is not
perfectly flat in lean mode: it drifted from 250 MB to 310 MB over the run.

`/health` reports the live figures, which is what to watch when tuning:

```json
{
  "status": "ok",
  "mode": "remote tiles",
  "renders": { "active": 1, "queued": 3, "limit": 1, "queueLimit": 16 },
  "maps": 1,
  "cache": { "entries": 0, "bytes": 0, "limitBytes": 0 },
  "memory": { "rssBytes": 272097280 }
}
```

## Limits and security notes

- There is no authentication or rate limiting. Put the service behind your
  own gateway or keep it on a private network if it should not be public.
- `url-` markers make the server fetch arbitrary URLs. Set
  `ALLOW_REMOTE_ICONS=false` when URLs can be built by untrusted users.
- Responses are cacheable for an hour, so a CDN or reverse-proxy cache in
  front of the service removes most repeat renders.
- In Mode A, tiles come from the public OpenFreeMap endpoint. It needs no
  key, but offers no SLA; use Mode B for production workloads.
