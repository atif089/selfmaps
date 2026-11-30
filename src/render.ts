import mbgl from '@maplibre/maplibre-gl-native';
import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import { ByteLru, readCapped } from './cache';
import { Camera } from './camera';
import { config } from './config';
import { MBTiles } from './mbtiles';
import { MarkerImage } from './markers';

// ---------------------------------------------------------------------------
// Tile backend
// ---------------------------------------------------------------------------

export const mbtiles: MBTiles | null = config.tilesUrl.startsWith('mbtiles://')
  ? new MBTiles(config.tilesUrl.replace('mbtiles://', ''))
  : null;

// libvips keeps its own operation cache; every input here is a one-off
// buffer, so it would only hold memory.
sharp.cache(false);

// ---------------------------------------------------------------------------
// LRU for remote resources (tiles, TileJSON), bounded by CACHE_MAX_MB —
// avoids refetching on every render since MapLibre Native keeps no cache of
// its own here. A budget of 0 turns it off.
// ---------------------------------------------------------------------------

const remoteCache = new ByteLru(config.cacheMaxBytes);

// ---------------------------------------------------------------------------
// Resource loader: every URL MapLibre Native needs goes through here.
//   local://fonts/...           glyph PBFs bundled in the image
//   mbtiles://tiles/z/x/y.pbf   local SQLite tile lookups (Mode B)
//   http(s)://...               remote TileJSON / tiles (Mode A)
// ---------------------------------------------------------------------------

function requestHandler(
  req: { url: string },
  callback: (err?: Error, res?: { data: Uint8Array }) => void
): void {
  const { url } = req;

  if (url.startsWith('local://')) {
    const rel = decodeURIComponent(url.slice('local://'.length));
    const filePath = path.join(config.assetsDir, rel);
    if (!filePath.startsWith(path.resolve(config.assetsDir))) {
      return callback(new Error('Invalid local resource path'));
    }
    // A fontstack may list fallbacks ("Noto Sans Regular,Noto Sans Bold"):
    // serve the first font that exists on disk.
    const fontMatch = rel.match(/^fonts\/([^/]+)\/(\d+-\d+\.pbf)$/);
    if (fontMatch) {
      for (const stack of decodeURIComponent(fontMatch[1]).split(',')) {
        const p = path.join(config.assetsDir, 'fonts', stack.trim(), fontMatch[2]);
        if (fs.existsSync(p)) return callback(undefined, { data: fs.readFileSync(p) });
      }
      return callback(undefined, { data: Buffer.alloc(0) });
    }
    fs.readFile(filePath, (err, data) =>
      err ? callback(err) : callback(undefined, { data })
    );
    return;
  }

  if (url.startsWith('mbtiles://')) {
    const m = url.match(/^mbtiles:\/\/tiles\/(\d+)\/(\d+)\/(\d+)/);
    if (!m || !mbtiles) return callback(new Error(`Bad mbtiles URL: ${url}`));
    try {
      const tile = mbtiles.getTile(Number(m[1]), Number(m[2]), Number(m[3]));
      // Missing tile: empty buffer is a valid empty vector tile.
      return callback(undefined, { data: tile ?? Buffer.alloc(0) });
    } catch (e: any) {
      return callback(e);
    }
  }

  if (/^https?:\/\//.test(url)) {
    const cached = remoteCache.get(url);
    if (cached) return callback(undefined, { data: cached });
    fetch(url, {
      signal: AbortSignal.timeout(config.fetchTimeoutMs),
      headers: { 'user-agent': 'selfmaps-static/1.0' },
    })
      .then(async (res) => {
        if (res.status === 204 || res.status === 404) {
          return callback(undefined, { data: Buffer.alloc(0) });
        }
        if (!res.ok) {
          return callback(new Error(`Upstream ${url} returned HTTP ${res.status}`));
        }
        const data = await readCapped(res, config.remoteTileMaxBytes);
        if (!data) {
          return callback(new Error(`Upstream ${url} exceeds ${config.remoteTileMaxBytes} bytes`));
        }
        remoteCache.set(url, data);
        callback(undefined, { data });
      })
      .catch((e) => callback(e));
    return;
  }

  callback(new Error(`Unsupported resource scheme: ${url}`));
}

// ---------------------------------------------------------------------------
// Map pool — native maps are expensive to create and not reentrant, so keep
// a bounded pool and queue excess requests. The bound is on all instances
// together: a map's pixel ratio is fixed at construction, so when the pool is
// full an idle map of the other ratio is discarded to make room.
// ---------------------------------------------------------------------------

interface PooledMap {
  map: mbgl.Map;
  ratio: number;
  renders: number;
}

class MapPool {
  private idle: PooledMap[] = [];
  private total = 0;
  private waiters: Array<{ ratio: number; resolve: (m: PooledMap) => void }> = [];

  constructor(private max: number, private maxRenders: number) {}

  get stats(): { maps: number; idle: number } {
    return { maps: this.total, idle: this.idle.length };
  }

  private create(ratio: number): PooledMap {
    return { map: new mbgl.Map({ request: requestHandler, ratio }), ratio, renders: 0 };
  }

  private destroy(entry: PooledMap): void {
    try {
      entry.map.release();
    } catch {
      /* already gone */
    }
  }

  async acquire(ratio: number): Promise<PooledMap> {
    const i = this.idle.findIndex((e) => e.ratio === ratio);
    if (i >= 0) return this.idle.splice(i, 1)[0];
    if (this.total < this.max) {
      this.total++;
      return this.create(ratio);
    }
    const other = this.idle.shift();
    if (other) {
      this.destroy(other);
      return this.create(ratio);
    }
    return new Promise((resolve) => this.waiters.push({ ratio, resolve }));
  }

  release(entry: PooledMap, broken: boolean): void {
    entry.renders++;
    const retire = broken || (this.maxRenders > 0 && entry.renders >= this.maxRenders);
    const waiter = this.waiters.shift();
    if (waiter) {
      if (!retire && waiter.ratio === entry.ratio) return waiter.resolve(entry);
      this.destroy(entry);
      return waiter.resolve(this.create(waiter.ratio));
    }
    if (retire) {
      this.destroy(entry);
      this.total--;
    } else {
      this.idle.push(entry);
    }
  }
}

const pool = new MapPool(config.poolSize, config.mapMaxRenders);

/** Live numbers for /health. */
export function renderStats(): { maps: number; idle: number; cacheEntries: number; cacheBytes: number } {
  return { ...pool.stats, cacheEntries: remoteCache.entries, cacheBytes: remoteCache.bytes };
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

export interface RenderJob {
  style: any;
  camera: Camera;
  width: number; // CSS px
  height: number;
  ratio: number; // 1 | 2
  images: MarkerImage[];
  /** Draw the attribution text bottom-right (default true). */
  attribution?: boolean;
}

export async function renderPng(job: RenderJob): Promise<Buffer> {
  const entry = await pool.acquire(job.ratio);
  const { map } = entry;
  let broken = false;
  const added: string[] = [];

  try {
    map.load(job.style);
    for (const img of job.images) {
      map.addImage(img.id, img.data, {
        width: img.width,
        height: img.height,
        pixelRatio: img.pixelRatio,
      });
      added.push(img.id);
    }

    const raw: Uint8Array = await new Promise((resolve, reject) => {
      map.render(
        {
          center: job.camera.center,
          zoom: job.camera.zoom,
          bearing: job.camera.bearing,
          pitch: job.camera.pitch,
          width: job.width,
          height: job.height,
        },
        (err, buffer) => (err ? reject(err) : resolve(buffer!))
      );
    });

    for (const id of added) {
      try {
        map.removeImage(id);
      } catch {
        /* image cleared with style reload */
      }
    }

    const pw = job.width * job.ratio;
    const ph = job.height * job.ratio;
    // One pipeline from raw pixels to PNG: compositing the attribution here
    // avoids decoding and re-encoding the finished image a second time.
    let img = sharp(raw, { raw: { width: pw, height: ph, channels: 4 } });
    const label = job.attribution === false ? null : attributionSvg(job.ratio, pw, ph);
    if (label) img = img.composite([{ input: label, gravity: 'southeast' }]);
    return await img.png().toBuffer();
  } catch (e) {
    broken = true;
    throw e;
  } finally {
    pool.release(entry, broken);
  }
}

/** Attribution label as an SVG, or null when disabled or larger than the image. */
function attributionSvg(ratio: number, maxW: number, maxH: number): Buffer | null {
  const text = config.attribution;
  if (!text) return null;
  const fs1 = 10 * ratio;
  const padX = 4 * ratio;
  const w = Math.ceil(text.length * fs1 * 0.56) + padX * 2;
  const h = fs1 + 6 * ratio;
  if (w > maxW || h > maxH) return null;
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
      `<rect width="${w}" height="${h}" fill="#ffffff" fill-opacity="0.6"/>` +
      `<text x="${padX}" y="${fs1 + 1 * ratio}" font-family="DejaVu Sans, sans-serif" font-size="${fs1}" fill="#333333">` +
      text.replace(/&/g, '&amp;').replace(/</g, '&lt;') +
      `</text></svg>`
  );
}
