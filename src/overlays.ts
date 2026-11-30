/**
 * Parses Mapbox Static Images API style overlay specs:
 *   pin-s-a+f00(lon,lat)            small pin, label "a", red
 *   pin-l-bus+00f(lon,lat)          large pin with the "bus" Maki icon
 *   url-https%3A%2F%2F...(lon,lat)  custom icon image
 *   path-5+f44-0.8+fa0-0.3(<enc>)   encoded polyline, stroke + optional fill
 *   geojson(<urlencoded geojson>)   GeoJSON overlay (simplestyle-spec aware)
 */

import { hasMakiIcon } from './maki';

export type MarkerSize = 's' | 'm' | 'l';

export interface Marker {
  lon: number;
  lat: number;
  kind: 'pin' | 'icon';
  color: string;
  size: MarkerSize;
  label?: string;
  /** Maki icon name drawn inside the pin instead of a text label. */
  symbol?: string;
  iconUrl?: string;
}

export interface PathOverlay {
  coords: [number, number][];
  strokeColor: string;
  strokeWidth: number;
  strokeOpacity: number;
  fillColor?: string;
  fillOpacity: number;
}

export interface GeoJsonOverlay {
  data: GeoJSON.FeatureCollection;
}

export interface Overlays {
  markers: Marker[];
  paths: PathOverlay[];
  geojson: GeoJsonOverlay[];
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** decodeURIComponent that reports malformed escapes as a 422 instead of a 500. */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(422, `Malformed percent-encoding: ${s.slice(0, 80)}`);
  }
}

/**
 * Mapbox pin labels are a letter, a number 0-99, or a Maki icon name. Anything
 * longer than two characters that names a Maki icon becomes a symbol;
 * everything else is a text label truncated to two characters.
 */
export function labelOrSymbol(raw: string | undefined): { label?: string; symbol?: string } {
  const s = (raw ?? '').trim();
  if (!s) return {};
  const name = s.toLowerCase();
  if (s.length > 2 && hasMakiIcon(name)) return { symbol: name };
  return { label: s.slice(0, 2).toUpperCase() };
}

/** Decodes a Google encoded polyline (precision 5) into [lon, lat] pairs. */
export function decodePolyline(str: string, precision = 5): [number, number][] {
  const factor = Math.pow(10, precision);
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < str.length) {
    for (const target of [0, 1]) {
      let shift = 0;
      let result = 0;
      let byte: number;
      do {
        byte = str.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (target === 0) lat += delta;
      else lng += delta;
    }
    coords.push([lng / factor, lat / factor]);
  }
  return coords;
}

/** Normalizes 3/6/8-digit hex into #rrggbb (alpha discarded). */
export function normalizeColor(hex: string | undefined, fallback: string): string {
  if (!hex) return fallback;
  let h = hex.replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(h)) {
    h = h.split('').map((c) => c + c).join('');
  }
  if (/^[0-9a-fA-F]{8}$/.test(h)) h = h.slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return fallback;
  return '#' + h.toLowerCase();
}

/** Splits on commas that are not inside parentheses. */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.filter((x) => x.length > 0);
}

function parseLonLat(args: string, context: string): [number, number] {
  const parts = safeDecode(args).split(',').map(Number);
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) {
    throw new HttpError(422, `Invalid coordinates in overlay: ${context}`);
  }
  const [lon, lat] = parts;
  if (lon < -180 || lon > 180 || lat < -85.0511 || lat > 85.0511) {
    throw new HttpError(422, `Coordinates out of range in overlay: ${context}`);
  }
  return [lon, lat];
}

const DEFAULT_PIN_COLOR = '#7e7e7e';

function parsePin(head: string, args: string, defaultColor: string): Marker {
  // pin-{size}[-{label|maki-icon}][+{color}]
  const m = head.match(/^pin-([sml])(?:-([^+]+))?(?:\+([0-9a-fA-F]{3,8}))?$/);
  if (!m) throw new HttpError(422, `Invalid marker spec: ${head}`);
  const [lon, lat] = parseLonLat(args, head);
  const { label, symbol } = labelOrSymbol(m[2] ? safeDecode(m[2]) : undefined);
  return {
    lon,
    lat,
    kind: 'pin',
    size: m[1] as MarkerSize,
    label,
    ...(symbol ? { symbol } : {}),
    color: normalizeColor(m[3], defaultColor),
  };
}

function parseUrlMarker(head: string, args: string): Marker {
  const url = safeDecode(head.slice('url-'.length));
  if (!/^https?:\/\//.test(url)) {
    throw new HttpError(422, `Marker icon URL must be http(s): ${url}`);
  }
  const [lon, lat] = parseLonLat(args, 'url marker');
  return { lon, lat, kind: 'icon', iconUrl: url, size: 'm', color: '#000000' };
}

function parsePath(head: string, args: string): PathOverlay {
  // path[-{strokeWidth}][+{strokeColor}[-{strokeOpacity}]][+{fillColor}[-{fillOpacity}]]
  const m = head.match(
    /^path(?:-(\d*\.?\d+))?(?:\+([0-9a-fA-F]{3,8})(?:-(\d*\.?\d+))?)?(?:\+([0-9a-fA-F]{3,8})(?:-(\d*\.?\d+))?)?$/
  );
  if (!m) throw new HttpError(422, `Invalid path spec: ${head}`);
  const coords = decodePolyline(safeDecode(args));
  if (coords.length < 2) throw new HttpError(422, 'Path polyline must contain at least 2 points');
  if (coords.length > 25000) throw new HttpError(422, 'Path polyline too long');
  return {
    coords,
    strokeWidth: m[1] !== undefined ? Math.min(Number(m[1]), 50) : 5,
    strokeColor: normalizeColor(m[2], '#3887be'),
    strokeOpacity: m[3] !== undefined ? Math.min(Number(m[3]), 1) : 1,
    fillColor: m[4] ? normalizeColor(m[4], '#3887be') : undefined,
    fillOpacity: m[5] !== undefined ? Math.min(Number(m[5]), 1) : 0.33,
  };
}

function parseGeoJson(args: string, maxBytes: number): GeoJsonOverlay {
  let raw: string;
  try {
    raw = decodeURIComponent(args);
  } catch {
    raw = args; // already-decoded JSON containing a literal "%"
  }
  if (Buffer.byteLength(raw) > maxBytes) {
    throw new HttpError(422, `GeoJSON overlay exceeds ${maxBytes} bytes`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(422, 'Invalid GeoJSON overlay: not valid JSON');
  }
  let fc: GeoJSON.FeatureCollection;
  if (parsed.type === 'FeatureCollection') fc = parsed;
  else if (parsed.type === 'Feature') fc = { type: 'FeatureCollection', features: [parsed] };
  else if (typeof parsed.type === 'string') {
    fc = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: parsed, properties: {} }],
    };
  } else {
    throw new HttpError(422, 'Invalid GeoJSON overlay: unknown type');
  }
  return { data: fc };
}

/**
 * Pulls Point features out of a GeoJSON overlay and converts them to pin
 * markers honoring simplestyle-spec properties (marker-color, marker-size,
 * marker-symbol). Non-point features stay in the overlay source.
 */
function extractGeoJsonPoints(
  overlay: GeoJsonOverlay,
  markers: Marker[],
  defaultColor: string
): void {
  const rest: GeoJSON.Feature[] = [];
  for (const f of overlay.data.features) {
    if (f.geometry && f.geometry.type === 'Point') {
      const p = (f.properties ?? {}) as Record<string, unknown>;
      const [lon, lat] = f.geometry.coordinates as [number, number];
      const sizeRaw = String(p['marker-size'] ?? 'm');
      const size: MarkerSize = sizeRaw === 'small' || sizeRaw === 's' ? 's'
        : sizeRaw === 'large' || sizeRaw === 'l' ? 'l' : 'm';
      const { label, symbol } = labelOrSymbol(
        p['marker-symbol'] != null ? String(p['marker-symbol']) : undefined
      );
      markers.push({
        lon,
        lat,
        kind: 'pin',
        size,
        color: normalizeColor(p['marker-color'] as string | undefined, defaultColor),
        label,
        ...(symbol ? { symbol } : {}),
      });
    } else {
      rest.push(f);
    }
  }
  overlay.data = { type: 'FeatureCollection', features: rest };
}

export function parseOverlays(
  spec: string | undefined,
  limits: {
    maxMarkers: number;
    maxGeoJsonBytes: number;
    allowRemoteIcons: boolean;
    /** Color for pins that do not specify one (depends on the pin style). */
    defaultPinColor?: string;
  }
): Overlays {
  const pinColor = limits.defaultPinColor ?? DEFAULT_PIN_COLOR;
  const overlays: Overlays = { markers: [], paths: [], geojson: [] };
  if (!spec) return overlays;

  // URL builders often percent-encode the structural characters too. JS
  // encodeURIComponent leaves "(" and ")" alone but escapes "," and "+";
  // stricter encoders escape everything. With no literal "(" left, undo one
  // whole level of encoding; otherwise restore just "," and "+". Payloads
  // are still decoded per overlay below, so this never double-decodes.
  if (!spec.includes('(')) spec = safeDecode(spec);
  else spec = spec.replace(/%2C/gi, ',').replace(/%2B/gi, '+');

  for (const item of splitTopLevel(spec)) {
    const open = item.indexOf('(');
    const close = item.lastIndexOf(')');
    if (open === -1 || close === -1 || close < open) {
      throw new HttpError(422, `Malformed overlay item: ${item.slice(0, 80)}`);
    }
    const head = item.slice(0, open);
    const args = item.slice(open + 1, close);

    if (head.startsWith('pin-')) {
      overlays.markers.push(parsePin(head, args, pinColor));
    } else if (head.startsWith('url-')) {
      if (!limits.allowRemoteIcons) {
        throw new HttpError(403, 'Remote marker icons are disabled (ALLOW_REMOTE_ICONS=false)');
      }
      overlays.markers.push(parseUrlMarker(head, args));
    } else if (head === 'path' || head.startsWith('path-') || head.startsWith('path+')) {
      overlays.paths.push(parsePath(head, args));
    } else if (head === 'geojson') {
      const g = parseGeoJson(args, limits.maxGeoJsonBytes);
      extractGeoJsonPoints(g, overlays.markers, pinColor);
      overlays.geojson.push(g);
    } else {
      throw new HttpError(422, `Unknown overlay type: ${head.slice(0, 40)}`);
    }
  }

  if (overlays.markers.length > limits.maxMarkers) {
    throw new HttpError(422, `Too many markers (max ${limits.maxMarkers})`);
  }
  return overlays;
}
