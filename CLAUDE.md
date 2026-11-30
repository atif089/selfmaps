# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Self-hosted implementation to generate static map images. Express + TypeScript service
that renders PNG map images server-side using MapLibre Native (`@maplibre/maplibre-gl-native`,
CPU rendering via Mesa llvmpipe, no browser/GPU). Two tile-source modes:

- **Mode A**: remote OpenMapTiles-schema TileJSON (default: OpenFreeMap public endpoint)
- **Mode B**: local MBTiles (SQLite) file, built via Planetiler (`docker-compose.selfhosted.yml` `ingest` service)

Which mode is active is decided at startup by `TILES_URL`: `mbtiles://...` → Mode B, else Mode A.
Check via `curl /health` — `{"mode": "self-hosted (mbtiles)"}` vs `{"mode": "remote tiles"}`.

## Commands

```bash
npm run build       # tsc -> dist/
npm run typecheck    # tsc --noEmit
npm test             # build + node:test suite (tests/unit, tests/integration)
npm start            # node dist/index.js
docker compose up -d --build                                    # Mode A, full stack
docker compose -f docker-compose.selfhosted.yml run --rm ingest  # Mode B: build MBTiles from OSM extract (AREA=<geofabrik-slug>)
docker compose -f docker-compose.selfhosted.yml up -d --build api  # Mode B: serve against local mbtiles
```

Tests need the native modules (MapLibre Native, better-sqlite3), which may not load on the host — notably on Windows. Run them in the built image instead: mount `tests/` (and a fresh `dist/`) into `selfmaps-api`, start Xvfb, then `node --test tests/unit/*.test.js tests/integration/*.test.js`. The public API is documented in `docs/API.md`; keep it in sync with behavior changes.

## Architecture

Request flow through `src/index.ts` `handleStatic`, shared by two routes: `GET /static/{overlays}/{position}/{size}` (default style) and the Mapbox-compatible `GET /styles/v1/{username}/{style_id}/static/...` (style picked per request by `style.ts` `resolveStyleName`: `STYLE_ALIASES` → local style file of that name → built-in Mapbox equivalents → default `STYLE`):

1. **Parse** — path split manually on `req.path` (not Express route params) because encoded
   GeoJSON overlays contain characters that would break normal route parsing.
2. `overlays.ts` `parseOverlays` — parses Mapbox-syntax overlay specs (`pin-`, `url-`, `path-`, `geojson(...)`) into `Overlays { markers, paths, geojson }`. Also extracts Point features out of GeoJSON into markers (simplestyle-spec `marker-color`/`marker-size`/`marker-symbol`). Pin labels longer than 2 chars that name a Maki icon (`maki.ts`, SVGs from `@mapbox/maki`) become a `symbol` instead of a text label. Structural `( ) , +` may arrive percent-encoded.
3. `camera.ts` `parsePosition` + `resolveCamera` — position segment is `lon,lat,zoom[,bearing[,pitch]]`, `auto` (fit to overlay bounds), or `[w,s,e,n]` bbox. Web Mercator math implemented locally (no turf/mapbox-gl-js dependency). `parsePadding` handles the CSS-style 1–4 value `?padding=`; uneven padding offsets the fitted camera.
4. `markers.ts` `buildMarkerImages` — rasterizes pin SVGs (sharp) or fetches remote icon URLs, deduplicated by content-derived id, into raw RGBA buffers for MapLibre's `addImage`. Two pin looks (`default`, `classic`) selected by `?pin_style=` / `PIN_STYLE`.
5. `style.ts` `buildStyle` — clones the base style JSON from `styles/{STYLE}.json`, swaps in the real tile source (`buildSource`), and appends overlay sources/layers (paths, geojson, marker symbol layers) *above* the base layers so overlays draw on top of labels, matching Mapbox Static Images behavior. `?before_layer=` splices them below a named base layer instead.
6. `render.ts` `renderPng` — acquires a MapLibre Native map instance from `MapPool` (native maps are expensive/non-reentrant; the pool is bounded across both pixel ratios and can retire a map after `MAP_MAX_RENDERS`), loads the style, adds marker images, renders raw pixels, composites the attribution and encodes PNG via sharp in one pipeline. On error the map instance is marked broken and discarded rather than returned to the pool.
7. Attribution text is composited bottom-right as an SVG overlay inside `renderPng` (`attributionSvg`) unless `?attribution=false`.

**Resource loading** (`render.ts` `requestHandler`, passed to `mbgl.Map`) is the single place all MapLibre Native resource fetches go through — three schemes:
- `local://fonts/...` — bundled glyph PBFs, tries each fallback font in a comma-separated fontstack
- `mbtiles://tiles/{z}/{x}/{y}.pbf` — reads from `MBTiles` (Mode B only), converts XYZ y to TMS
- `http(s)://` — remote TileJSON/tiles (Mode A), with an in-process LRU cache bounded in bytes (`remoteCache`, `cache.ts` `ByteLru`)

`mbtiles.ts` `MBTiles` is a thin read-only better-sqlite3 wrapper; handles gzip-compressed tile blobs transparently.

Errors throughout use `HttpError(status, message)` (from `overlays.ts`) caught centrally in `index.ts` and returned as Mapbox-style `{"message": "..."}` JSON.

**Docker/runtime note**: `docker-entrypoint.sh` starts a headless Xvfb before `node dist/index.js` — MapLibre Native's GL context needs an X display even for off-screen CPU rendering.

## Config

All runtime config is env-driven through `src/config.ts` (single source of truth for defaults) — see README "Configuration (env)" table for the full var list (`TILES_URL`, `PORT`, `POOL_SIZE`, `MAX_DIM`, `ALLOW_REMOTE_ICONS`, `ATTRIBUTION`, `STYLE`, `STYLE_ALIASES`, `MAX_MARKERS`, `MAX_GEOJSON_BYTES`, `FETCH_TIMEOUT_MS`, and the load limits `MAX_QUEUE`, `QUEUE_TIMEOUT_MS`, `CACHE_MAX_MB`, `MAP_MAX_RENDERS`, `MAX_PIXELS`).

**Load limits**: `limiter.ts` `Limiter` gates the costly part of `handleStatic` (icon downloads, render, encode) to `POOL_SIZE` concurrent requests with a bounded, timed queue; overflow is a 503 with `Retry-After`. `docker-compose.lean.yml` is an override that runs the service in a small fixed footprint (see `docs/API.md` "Running lean").

Custom styles must keep the vector source named `openmaptiles` and glyphs pointed at `local://fonts/{fontstack}/{range}.pbf` (see `style.ts` `buildSource`/`loadBaseStyle`).
