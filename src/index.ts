import express from 'express';
import { config } from './config';
import { parsePosition, resolveCamera } from './camera';
import { buildMarkerImages } from './markers';
import { HttpError, parseOverlays } from './overlays';
import { addAttribution, mbtiles, renderPng } from './render';
import { buildSource, buildStyle } from './style';

const app = express();
app.disable('x-powered-by');

const sourceSpec = buildSource(mbtiles);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', mode: mbtiles ? 'self-hosted (mbtiles)' : 'remote tiles' });
});

/**
 * GET /static/{overlays}/{lon},{lat},{zoom}[,{bearing}[,{pitch}]]/{width}x{height}[@2x]
 * GET /static/{lon},{lat},{zoom}.../{width}x{height}[@2x]            (no overlays)
 * Position may also be "auto" or "[minLon,minLat,maxLon,maxLat]".
 * Optional query: ?padding=64  (auto/bbox fitting)  ?attribution=false
 */
app.get(/^\/static\/.+/, async (req, res) => {
  try {
    // Parse from req.path (still percent-encoded) so encoded GeoJSON
    // overlays cannot break path segmentation.
    const parts = req.path.slice('/static/'.length).split('/').filter(Boolean);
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

    const overlays = parseOverlays(overlayStr, config);
    const spec = parsePosition(decodeURIComponent(posStr));
    const padding = Math.max(0, Math.min(Number(req.query.padding) || 64, Math.min(width, height) / 2 - 8));
    const camera = resolveCamera(spec, overlays, width, height, padding);

    const { images, iconIdFor } = await buildMarkerImages(overlays.markers, ratio);
    const style = buildStyle(sourceSpec, overlays, iconIdFor);

    let png = await renderPng({ style, camera, width, height, ratio, images });
    if (req.query.attribution !== 'false') {
      png = await addAttribution(png, ratio);
    }

    res
      .set('Content-Type', 'image/png')
      .set('Cache-Control', 'public, max-age=3600')
      .set('Access-Control-Allow-Origin', '*')
      .send(png);
  } catch (e: any) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status >= 500) console.error('render error:', e);
    res.status(status).json({ message: e.message ?? 'Internal error' });
  }
});

app.use((_req, res) => {
  res.status(404).json({ message: 'Not found. Try /static/{lon},{lat},{zoom}/{w}x{h}' });
});

app.listen(config.port, () => {
  console.log(`selfmaps static API listening on :${config.port} (tiles: ${config.tilesUrl})`);
});
