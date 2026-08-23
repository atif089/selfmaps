import mbgl from '@maplibre/maplibre-gl-native';
import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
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

// ---------------------------------------------------------------------------
// Small LRU for remote resources (tiles, TileJSON) — avoids refetching on
// every render since MapLibre Native keeps no cache of its own here.
// ---------------------------------------------------------------------------

const CACHE_MAX = 500;
const remoteCache = new Map<string, Buffer>();

function cacheGet(url: string): Buffer | undefined {
  const hit = remoteCache.get(url);
  if (hit) {
    remoteCache.delete(url);
    remoteCache.set(url, hit); // refresh recency
  }
  return hit;
}

function cachePut(url: string, data: Buffer): void {
  if (remoteCache.size >= CACHE_MAX) {
    const oldest = remoteCache.keys().next().value;
    if (oldest !== undefined) remoteCache.delete(oldest);
  }
  remoteCache.set(url, data);
}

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
    const cached = cacheGet(url);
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
        const data = Buffer.from(await res.arrayBuffer());
        cachePut(url, data);
        callback(undefined, { data });
      })
      .catch((e) => callback(e));
    return;
  }

  callback(new Error(`Unsupported resource scheme: ${url}`));
}

// ---------------------------------------------------------------------------
// Map pool — native maps are expensive to create and not reentrant, so keep
// a bounded pool per pixel ratio and queue excess requests.
// ---------------------------------------------------------------------------

class MapPool {
  private idle: mbgl.Map[] = [];
  private total = 0;
  private waiters: Array<(m: mbgl.Map) => void> = [];

  constructor(private ratio: number, private max: number) {}

  async acquire(): Promise<mbgl.Map> {
    const existing = this.idle.pop();
    if (existing) return existing;
    if (this.total < this.max) {
      this.total++;
      return new mbgl.Map({ request: requestHandler, ratio: this.ratio });
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(map: mbgl.Map, broken: boolean): void {
    if (broken) {
      try {
        map.release();
      } catch {
        /* already gone */
      }
      this.total--;
      // Replace eagerly if someone is waiting.
      const waiter = this.waiters.shift();
      if (waiter) {
        this.total++;
        waiter(new mbgl.Map({ request: requestHandler, ratio: this.ratio }));
      }
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) waiter(map);
    else this.idle.push(map);
  }
}

const pools = new Map<number, MapPool>();

function poolFor(ratio: number): MapPool {
  let p = pools.get(ratio);
  if (!p) {
    p = new MapPool(ratio, config.poolSize);
    pools.set(ratio, p);
  }
  return p;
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
}

export async function renderPng(job: RenderJob): Promise<Buffer> {
  const pool = poolFor(job.ratio);
  const map = await pool.acquire();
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
    return sharp(raw, { raw: { width: pw, height: ph, channels: 4 } })
      .png()
      .toBuffer();
  } catch (e) {
    broken = true;
    throw e;
  } finally {
    pool.release(map, broken);
  }
}

/** Composites attribution text into the bottom-right corner. */
export async function addAttribution(png: Buffer, ratio: number): Promise<Buffer> {
  const text = config.attribution;
  if (!text) return png;
  const fs1 = 10 * ratio;
  const padX = 4 * ratio;
  const w = Math.ceil(text.length * fs1 * 0.56) + padX * 2;
  const h = fs1 + 6 * ratio;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
    `<rect width="${w}" height="${h}" fill="#ffffff" fill-opacity="0.6"/>` +
    `<text x="${padX}" y="${fs1 + 1 * ratio}" font-family="DejaVu Sans, sans-serif" font-size="${fs1}" fill="#333333">` +
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;') +
    `</text></svg>`;
  return sharp(png)
    .composite([{ input: Buffer.from(svg), gravity: 'southeast' }])
    .png()
    .toBuffer();
}
