import fs from 'node:fs';
import path from 'node:path';

/**
 * Maki icon lookup for pin markers (`pin-s-bus+f00(...)`), backed by the SVG
 * files shipped in the @mapbox/maki package (CC0). Icons are 15x15 and made
 * of plain <path d="..."> elements, so only the path data is kept.
 */

let iconsDir: string | null | undefined;

function dir(): string | null {
  if (iconsDir === undefined) {
    try {
      iconsDir = path.join(path.dirname(require.resolve('@mapbox/maki')), 'icons');
    } catch {
      iconsDir = null; // package missing: every lookup misses, labels still work
    }
  }
  return iconsDir;
}

const cache = new Map<string, string[]>();

/** Returns the SVG path data of a Maki icon, or null when there is no such icon. */
export function makiPaths(name: string): string[] | null {
  const cached = cache.get(name);
  if (cached) return cached;

  let paths: string[] | null = null;
  const base = dir();
  if (base && /^[a-z0-9-]+$/.test(name)) {
    try {
      const svg = fs.readFileSync(path.join(base, `${name}.svg`), 'utf8');
      const found = [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);
      if (found.length > 0) paths = found;
    } catch {
      /* no such icon */
    }
  }
  // Only real icons are remembered: unknown names come from request input
  // and would otherwise grow this map without bound.
  if (paths) cache.set(name, paths);
  return paths;
}

export function hasMakiIcon(name: string): boolean {
  return makiPaths(name) !== null;
}

/** Maki icons are drawn on a 15x15 grid. */
export const MAKI_SIZE = 15;
