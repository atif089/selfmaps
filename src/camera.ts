import { HttpError, Overlays } from './overlays';

export interface Camera {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export interface CameraSpec {
  mode: 'explicit' | 'auto' | 'bbox';
  camera?: Camera;
  bbox?: [number, number, number, number];
}

const TILE = 512; // MapLibre world size at zoom 0

const lon2x = (lon: number) => (lon + 180) / 360;
const lat2y = (lat: number) => {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};
const x2lon = (x: number) => x * 360 - 180;
const y2lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Parses the position path segment: "lon,lat,zoom[,bearing[,pitch]]" | "auto" | "[w,s,e,n]". */
export function parsePosition(seg: string): CameraSpec {
  if (seg === 'auto') return { mode: 'auto' };

  if (seg.startsWith('[') && seg.endsWith(']')) {
    const nums = seg.slice(1, -1).split(',').map(Number);
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      throw new HttpError(422, `Invalid bounding box: ${seg}`);
    }
    return { mode: 'bbox', bbox: nums as [number, number, number, number] };
  }

  const nums = seg.split(',').map(Number);
  if (nums.length < 3 || nums.length > 5 || nums.some((n) => !Number.isFinite(n))) {
    throw new HttpError(
      422,
      'Invalid position. Expected "lon,lat,zoom[,bearing[,pitch]]", "auto" or "[minLon,minLat,maxLon,maxLat]"'
    );
  }
  const [lon, lat, zoom, bearing = 0, pitch = 0] = nums;
  if (lon < -180 || lon > 180 || lat < -85.0511 || lat > 85.0511) {
    throw new HttpError(422, 'Center coordinate out of range');
  }
  return {
    mode: 'explicit',
    camera: {
      center: [lon, lat],
      zoom: clamp(zoom, 0, 22),
      bearing: ((bearing % 360) + 360) % 360,
      pitch: clamp(pitch, 0, 60),
    },
  };
}

/** Computes the bounding box of every overlay coordinate. Returns undefined when there are none. */
export function overlayBounds(overlays: Overlays): [number, number, number, number] | undefined {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  const eat = (lon: number, lat: number) => {
    minLon = Math.min(minLon, lon);
    minLat = Math.min(minLat, lat);
    maxLon = Math.max(maxLon, lon);
    maxLat = Math.max(maxLat, lat);
  };
  const eatCoords = (c: any): void => {
    if (typeof c[0] === 'number') eat(c[0], c[1]);
    else for (const inner of c) eatCoords(inner);
  };

  for (const m of overlays.markers) eat(m.lon, m.lat);
  for (const p of overlays.paths) for (const [lon, lat] of p.coords) eat(lon, lat);
  for (const g of overlays.geojson) {
    for (const f of g.data.features) {
      if (!f.geometry) continue;
      if (f.geometry.type === 'GeometryCollection') {
        for (const geom of f.geometry.geometries) eatCoords((geom as any).coordinates);
      } else {
        eatCoords((f.geometry as any).coordinates);
      }
    }
  }
  if (!Number.isFinite(minLon)) return undefined;
  return [minLon, minLat, maxLon, maxLat];
}

/** Fits a bbox into width x height (CSS px) with padding, mirroring fitBounds. */
export function fitBounds(
  bbox: [number, number, number, number],
  width: number,
  height: number,
  padding: number
): Camera {
  const [w, s, e, n] = bbox;
  const dx = Math.abs(lon2x(e) - lon2x(w));
  const dy = Math.abs(lat2y(s) - lat2y(n));
  const pw = Math.max(width - 2 * padding, 16);
  const ph = Math.max(height - 2 * padding, 16);

  let zoom: number;
  if (dx < 1e-9 && dy < 1e-9) {
    zoom = 14; // single point
  } else {
    zoom = Math.min(
      Math.log2(pw / (Math.max(dx, 1e-9) * TILE)),
      Math.log2(ph / (Math.max(dy, 1e-9) * TILE))
    );
  }
  const cx = (lon2x(w) + lon2x(e)) / 2;
  const cy = (lat2y(s) + lat2y(n)) / 2;
  return {
    center: [x2lon(cx), y2lat(cy)],
    zoom: clamp(zoom, 0, 18),
    bearing: 0,
    pitch: 0,
  };
}

export function resolveCamera(
  spec: CameraSpec,
  overlays: Overlays,
  width: number,
  height: number,
  padding: number
): Camera {
  if (spec.mode === 'explicit') return spec.camera!;
  if (spec.mode === 'bbox') return fitBounds(spec.bbox!, width, height, padding);
  const bounds = overlayBounds(overlays);
  if (!bounds) {
    throw new HttpError(422, '"auto" position requires at least one overlay');
  }
  return fitBounds(bounds, width, height, padding);
}
