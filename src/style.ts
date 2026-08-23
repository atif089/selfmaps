import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { MBTiles } from './mbtiles';
import { Marker, Overlays } from './overlays';

let baseStyleCache: any;

function loadBaseStyle(): any {
  if (!baseStyleCache) {
    const p = path.join(config.assetsDir, 'styles', `${config.styleName}.json`);
    baseStyleCache = JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  return structuredClone(baseStyleCache);
}

/** Builds the vector source spec for the configured tile backend. */
export function buildSource(mbtiles: MBTiles | null): object {
  if (mbtiles) {
    const meta = mbtiles.metadata;
    return {
      type: 'vector',
      tiles: ['mbtiles://tiles/{z}/{x}/{y}.pbf'],
      minzoom: meta.minzoom,
      maxzoom: meta.maxzoom,
      ...(meta.bounds ? { bounds: meta.bounds } : {}),
    };
  }
  return { type: 'vector', url: config.tilesUrl };
}

/**
 * Returns a complete style for one request: base style with the real tile
 * source plus overlay sources/layers (paths, geojson, marker symbols)
 * appended above everything so they render on top of labels, exactly like
 * the Mapbox Static Images API does.
 */
export function buildStyle(
  sourceSpec: object,
  overlays: Overlays,
  iconIdFor: (m: Marker) => string
): any {
  const style = loadBaseStyle();
  style.sources.openmaptiles = sourceSpec;

  overlays.paths.forEach((p, i) => {
    const closed =
      p.coords.length > 3 &&
      p.coords[0][0] === p.coords[p.coords.length - 1][0] &&
      p.coords[0][1] === p.coords[p.coords.length - 1][1];

    style.sources[`ov-path-${i}`] = {
      type: 'geojson',
      data: {
        type: 'Feature',
        properties: {},
        geometry: p.fillColor
          ? {
              type: 'Polygon',
              coordinates: [closed ? p.coords : [...p.coords, p.coords[0]]],
            }
          : { type: 'LineString', coordinates: p.coords },
      },
    };
    if (p.fillColor) {
      style.layers.push({
        id: `ov-path-fill-${i}`,
        type: 'fill',
        source: `ov-path-${i}`,
        paint: { 'fill-color': p.fillColor, 'fill-opacity': p.fillOpacity },
      });
    }
    if (p.strokeWidth > 0) {
      style.layers.push({
        id: `ov-path-line-${i}`,
        type: 'line',
        source: `ov-path-${i}`,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': p.strokeColor,
          'line-width': p.strokeWidth,
          'line-opacity': p.strokeOpacity,
        },
      });
    }
  });

  overlays.geojson.forEach((g, i) => {
    if (g.data.features.length === 0) return;
    style.sources[`ov-geojson-${i}`] = { type: 'geojson', data: g.data };
    // simplestyle-spec properties with Mapbox-compatible defaults
    style.layers.push({
      id: `ov-geojson-fill-${i}`,
      type: 'fill',
      source: `ov-geojson-${i}`,
      filter: ['==', '$type', 'Polygon'],
      paint: {
        'fill-color': ['coalesce', ['get', 'fill'], '#3887be'],
        'fill-opacity': ['coalesce', ['get', 'fill-opacity'], 0.33],
      },
    });
    style.layers.push({
      id: `ov-geojson-line-${i}`,
      type: 'line',
      source: `ov-geojson-${i}`,
      filter: ['any', ['==', '$type', 'LineString'], ['==', '$type', 'Polygon']],
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': ['coalesce', ['get', 'stroke'], '#3887be'],
        'line-width': ['coalesce', ['get', 'stroke-width'], 2],
        'line-opacity': ['coalesce', ['get', 'stroke-opacity'], 1],
      },
    });
  });

  if (overlays.markers.length > 0) {
    style.sources['ov-markers'] = {
      type: 'geojson',
      data: {
        type: 'FeatureCollection',
        features: overlays.markers.map((m) => ({
          type: 'Feature',
          properties: { icon: iconIdFor(m), anchor: m.kind === 'pin' ? 'bottom' : 'center' },
          geometry: { type: 'Point', coordinates: [m.lon, m.lat] },
        })),
      },
    };
    for (const anchor of ['center', 'bottom'] as const) {
      style.layers.push({
        id: `ov-markers-${anchor}`,
        type: 'symbol',
        source: 'ov-markers',
        filter: ['==', ['get', 'anchor'], anchor],
        layout: {
          'icon-image': ['get', 'icon'],
          'icon-anchor': anchor,
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-size': 1,
        },
      });
    }
  }

  return style;
}
