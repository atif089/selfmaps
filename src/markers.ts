import sharp from 'sharp';
import { readCapped } from './cache';
import { config } from './config';
import { MAKI_SIZE, makiPaths } from './maki';
import { HttpError, Marker, MarkerSize } from './overlays';

export interface MarkerImage {
  id: string;
  data: Buffer; // raw RGBA
  width: number; // physical pixels
  height: number;
  pixelRatio: number;
  anchor: 'bottom' | 'center';
}

const PIN_W = 27;
const PIN_H = 41;
const SCALES: Record<MarkerSize, number> = { s: 0.75, m: 1, l: 1.3 };

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function isDark(hex: string): boolean {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b < 150;
}

/**
 * Pin looks. "default" is the flat teardrop with a white outline; "classic"
 * is a round-headed pin tapering to a fine point, outlined and dotted in a
 * darker shade of its own color, red unless a color is given.
 */
export const PIN_STYLES = ['default', 'classic'] as const;
export type PinStyle = (typeof PIN_STYLES)[number];

export function parsePinStyle(raw: string | undefined, fallback: string): PinStyle {
  const v = (raw ?? fallback).toLowerCase();
  if (!(PIN_STYLES as readonly string[]).includes(v)) {
    throw new HttpError(422, `Invalid pin_style "${v}". Expected one of: ${PIN_STYLES.join(', ')}`);
  }
  return v as PinStyle;
}

/** Color used for pins with no explicit color, per style. */
export const PIN_DEFAULT_COLORS: Record<PinStyle, string> = {
  default: '#7e7e7e',
  classic: '#ea4335',
};

const PIN_PATHS: Record<PinStyle, string> = {
  default:
    'M13.5 0.5C6.32 0.5 0.5 6.32 0.5 13.5c0 2.6.78 5.02 2.13 7.04L13.5 40.5l10.87-19.96A12.94 12.94 0 0 0 26.5 13.5C26.5 6.32 20.68 0.5 13.5 0.5z',
  classic:
    'M13.5 40.5c-1.2-7.5-4.6-11.6-7.6-15.4C3.2 21.8 1 18.6 1 13.5 1 6.6 6.6 1 13.5 1S26 6.6 26 13.5c0 5.1-2.2 8.3-4.9 11.6-3 3.8-6.4 7.9-7.6 15.4z',
};

/** Scales each RGB channel of #rrggbb by `f` (0-1) to get a darker shade. */
function shade(hex: string, f: number): string {
  const ch = (i: number) =>
    Math.round(parseInt(hex.slice(i, i + 2), 16) * f)
      .toString(16)
      .padStart(2, '0');
  return `#${ch(1)}${ch(3)}${ch(5)}`;
}

function pinSvg(
  pinStyle: PinStyle,
  color: string,
  label: string | undefined,
  symbol: string | undefined,
  w: number,
  h: number
): string {
  const fg = isDark(color) ? '#ffffff' : '#404040';
  const icon = symbol ? makiPaths(symbol) : null;
  const off = 13.5 - MAKI_SIZE / 2; // center the 15x15 icon in the pin head
  const inner = icon
    ? `<g transform="translate(${off} ${off})" fill="${fg}">${icon.map((d) => `<path d="${d}"/>`).join('')}</g>`
    : label
    ? `<text x="13.5" y="17.5" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold" text-anchor="middle" fill="${fg}">${escapeXml(label)}</text>`
    : pinStyle === 'classic'
    ? `<circle cx="13.5" cy="13.5" r="4.5" fill="${shade(color, 0.55)}"/>`
    : `<circle cx="13.5" cy="13.5" r="4.5" fill="${fg}" fill-opacity="0.9"/>`;
  const stroke = pinStyle === 'classic' ? shade(color, 0.7) : '#ffffff';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${PIN_W} ${PIN_H}">` +
    `<path fill="${color}" stroke="${stroke}" stroke-width="1" stroke-linejoin="round" d="${PIN_PATHS[pinStyle]}"/>` +
    inner +
    `</svg>`
  );
}

async function rasterize(svg: string, w: number, h: number): Promise<Buffer> {
  return sharp(Buffer.from(svg)).resize(w, h).ensureAlpha().raw().toBuffer();
}

async function fetchIcon(url: string, ratio: number): Promise<Omit<MarkerImage, 'id' | 'anchor'>> {
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(config.fetchTimeoutMs),
      headers: { 'user-agent': 'selfmaps-static/1.0' },
    });
  } catch (e: any) {
    throw new HttpError(422, `Failed to fetch marker icon ${url}: ${e.message}`);
  }
  if (!res.ok) throw new HttpError(422, `Marker icon ${url} returned HTTP ${res.status}`);
  const buf = await readCapped(res, config.remoteIconMaxBytes);
  if (!buf) {
    throw new HttpError(422, `Marker icon ${url} exceeds ${config.remoteIconMaxBytes} bytes`);
  }
  const img = sharp(buf, { limitInputPixels: 1024 * 1024 });
  const meta = await img.metadata();
  const width = Math.min(meta.width ?? 64, 256);
  const height = Math.min(meta.height ?? 64, 256);
  const data = await img.resize(width, height).ensureAlpha().raw().toBuffer();
  return { data, width, height, pixelRatio: 1 };
}

/**
 * Builds the deduplicated set of icon images needed by the request's markers
 * and tags each marker (in place, via the returned map) with its image id.
 */
export async function buildMarkerImages(
  markers: Marker[],
  ratio: number,
  pinStyle: PinStyle = 'default'
): Promise<{ images: MarkerImage[]; iconIdFor: (m: Marker) => string }> {
  const images = new Map<string, MarkerImage>();

  const idFor = (m: Marker): string =>
    m.kind === 'icon'
      ? `icon-${Buffer.from(m.iconUrl!).toString('base64url').slice(0, 48)}`
      : `pin${pinStyle === 'default' ? '' : `:${pinStyle}`}-${m.size}-${m.color.slice(1)}-${m.symbol ? `maki:${m.symbol}` : m.label ?? ''}`;

  for (const m of markers) {
    const id = idFor(m);
    if (images.has(id)) continue;
    if (m.kind === 'icon') {
      const img = await fetchIcon(m.iconUrl!, ratio);
      images.set(id, { id, anchor: 'center', ...img });
    } else {
      const scale = SCALES[m.size];
      const w = Math.round(PIN_W * scale * ratio);
      const h = Math.round(PIN_H * scale * ratio);
      const data = await rasterize(pinSvg(pinStyle, m.color, m.label, m.symbol, w, h), w, h);
      images.set(id, { id, data, width: w, height: h, pixelRatio: ratio / 1, anchor: 'bottom' });
    }
  }
  return { images: [...images.values()], iconIdFor: idFor };
}
