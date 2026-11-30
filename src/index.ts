import express, { Request, Response } from 'express';
import { config } from './config';
import { parsePadding, parsePosition, resolveCamera } from './camera';
import { PIN_DEFAULT_COLORS, buildMarkerImages, parsePinStyle } from './markers';
import { HttpError, parseOverlays, safeDecode } from './overlays';
import { Limiter } from './limiter';
import { mbtiles, renderPng, renderStats } from './render';
import { buildSource, buildStyle, resolveStyleName } from './style';

const app = express();
app.disable('x-powered-by');

const sourceSpec = buildSource(mbtiles);

/** Bounds how many requests render at once and how many may wait. */
const limiter = new Limiter(config.poolSize, config.maxQueue, config.queueTimeoutMs);

app.get('/health', (_req, res) => {
  const { maps, cacheEntries, cacheBytes } = renderStats();
  res.json({
    status: 'ok',
    mode: mbtiles ? 'self-hosted (mbtiles)' : 'remote tiles',
    renders: limiter.stats,
    maps,
    cache: { entries: cacheEntries, bytes: cacheBytes, limitBytes: config.cacheMaxBytes },
    memory: { rssBytes: process.memoryUsage().rss },
  });
});

/** First value of a query parameter as a string (repeated params keep the first). */
function queryString(v: unknown): string | undefined {
  if (Array.isArray(v)) v = v[0];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Renders `{overlays}/{position}/{size}` (the part after ".../static/").
 * `rest` is still percent-encoded so encoded GeoJSON overlays cannot break
 * path segmentation.
 */
async function handleStatic(
  req: Request,
  res: Response,
  rest: string,
  styleName: string
): Promise<void> {
  try {
    const parts = rest.split('/').filter(Boolean);
    let overlayStr: string | undefined;
    let posStr: string;
    let sizeStr: string;
    if (parts.length === 2) {
      [posStr, sizeStr] = parts;
    } else if (parts.length === 3) {
      [overlayStr, posStr, sizeStr] = parts;
    } else {
      throw new HttpError(
        404,
        'Expected /static/{overlays}/{position}/{width}x{height}[@2x]'
      );
    }

    const sizeMatch = sizeStr.match(/^(\d+)x(\d+)(@2x)?$/);
    if (!sizeMatch) {
      throw new HttpError(422, `Invalid size "${sizeStr}". Expected {width}x{height}[@2x]`);
    }
    const width = Number(sizeMatch[1]);
    const height = Number(sizeMatch[2]);
    const ratio = sizeMatch[3] ? 2 : 1;
    if (width < 1 || height < 1 || width > config.maxDim || height > config.maxDim) {
      throw new HttpError(422, `Width and height must be between 1 and ${config.maxDim}`);
    }
    if (config.maxPixels > 0 && width * height * ratio * ratio > config.maxPixels) {
      throw new HttpError(
        422,
        `Image too large: ${width * ratio}x${height * ratio} pixels exceeds the limit of ${config.maxPixels}`
      );
    }

    const pinStyle = parsePinStyle(queryString(req.query.pin_style), config.pinStyle);
    const overlays = parseOverlays(overlayStr, {
      ...config,
      defaultPinColor: PIN_DEFAULT_COLORS[pinStyle],
    });
    const spec = parsePosition(safeDecode(posStr));
    const padding = parsePadding(queryString(req.query.padding), width, height);
    const camera = resolveCamera(spec, overlays, width, height, padding);

    // Everything above is cheap validation. The costly part (icon downloads,
    // tile loading, rendering, encoding) only runs inside a limiter slot.
    const png = await limiter.run(async () => {
      if (req.socket.destroyed) return null; // client gave up while queued
      const { images, iconIdFor } = await buildMarkerImages(overlays.markers, ratio, pinStyle);
      const style = buildStyle(sourceSpec, overlays, iconIdFor, {
        styleName,
        beforeLayer: queryString(req.query.before_layer),
      });
      return renderPng({
        style,
        camera,
        width,
        height,
        ratio,
        images,
        attribution: req.query.attribution !== 'false',
      });
    });
    if (!png) return;

    res
      .set('Content-Type', 'image/png')
      .set('Cache-Control', 'public, max-age=3600')
      .set('Access-Control-Allow-Origin', '*')
      .send(png);
  } catch (e: any) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 503) res.set('Retry-After', '5');
    else if (status >= 500) console.error('render error:', e);
    res.status(status).json({ message: e.message ?? 'Internal error' });
  }
}

/**
 * GET /static/{overlays}/{lon},{lat},{zoom}[,{bearing}[,{pitch}]]/{width}x{height}[@2x]
 * GET /static/{lon},{lat},{zoom}.../{width}x{height}[@2x]            (no overlays)
 * Position may also be "auto" or "[minLon,minLat,maxLon,maxLat]".
 * Optional query: ?padding=64 (auto/bbox fitting; 1-4 CSS-style values)
 *                 ?attribution=false  ?before_layer={layer id}
 *                 ?pin_style=default|classic
 */
app.get(/^\/static\/.+/, (req, res) =>
  handleStatic(req, res, req.path.slice('/static/'.length), config.styleName)
);

/**
 * Mapbox Static Images API path, so existing clients only need a new host:
 * GET /styles/v1/{username}/{style_id}/static/{overlays}/{position}/{size}
 * The style is mapped to a local one (see resolveStyleName); access_token
 * and other Mapbox-only query parameters are accepted and ignored.
 */
const MAPBOX_ROUTE = /^\/styles\/v1\/([^/]+)\/([^/]+)\/static\/(.+)$/;
app.get(MAPBOX_ROUTE, (req, res) => {
  const [, username, styleId, rest] = req.path.match(MAPBOX_ROUTE)!;
  return handleStatic(req, res, rest, resolveStyleName(username, styleId));
});

app.use((_req, res) => {
  res.status(404).json({ message: 'Not found. Try /static/{lon},{lat},{zoom}/{w}x{h}' });
});

app.listen(config.port, () => {
  console.log(`selfmaps static API listening on :${config.port} (tiles: ${config.tilesUrl})`);
});
