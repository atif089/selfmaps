import path from 'node:path';

/** Parses "mapbox/streets-v12=alt,acme/brand=basic" into a lowercase-keyed map. */
const aliases = (v: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const pair of (v ?? '').split(',')) {
    const [from, to] = pair.split('=').map((x) => x.trim());
    if (from && to) out[from.toLowerCase()] = to;
  }
  return out;
};

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const config = {
  port: num(process.env.PORT, 8080),

  /**
   * Tile source. Two forms:
   *  - https URL of an OpenMapTiles-schema TileJSON endpoint (Mode A),
   *    e.g. https://tiles.openfreemap.org/planet
   *  - mbtiles:///data/tiles.mbtiles for a local MBTiles file (Mode B)
   */
  tilesUrl: process.env.TILES_URL ?? 'https://tiles.openfreemap.org/planet',

  /** Number of pooled MapLibre Native map instances per pixel ratio. */
  poolSize: num(process.env.POOL_SIZE, 4),

  /** Maximum width/height in CSS pixels (doubled internally for @2x). */
  maxDim: num(process.env.MAX_DIM, 2048),

  /** Allow `url-...` marker icons fetched over http(s). */
  allowRemoteIcons: (process.env.ALLOW_REMOTE_ICONS ?? 'true') === 'true',

  /** Attribution text drawn bottom-right. Empty string disables. */
  attribution: process.env.ATTRIBUTION ?? '© OpenStreetMap contributors',

  /** Directory containing styles/ and fonts/. */
  assetsDir: process.env.ASSETS_DIR ?? path.resolve(__dirname, '..'),

  /** Default style; also the fallback for unknown Mapbox-route style ids. */
  styleName: process.env.STYLE ?? 'basic',

  /** Default pin marker look: "default" (flat teardrop) or "classic" (round-headed red pin). */
  pinStyle: process.env.PIN_STYLE ?? 'default',

  /**
   * Extra `{username}/{style_id}` (or bare `{style_id}`) -> local style name
   * mappings for the Mapbox-compatible route, e.g.
   * STYLE_ALIASES="mapbox/streets-v12=alt,acme/brand=dark".
   */
  styleAliases: aliases(process.env.STYLE_ALIASES),

  maxMarkers: num(process.env.MAX_MARKERS, 100),
  maxGeoJsonBytes: num(process.env.MAX_GEOJSON_BYTES, 256 * 1024),
  remoteIconMaxBytes: 2 * 1024 * 1024,
  fetchTimeoutMs: num(process.env.FETCH_TIMEOUT_MS, 15000),
};
