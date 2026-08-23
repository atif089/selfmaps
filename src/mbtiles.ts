import Database from 'better-sqlite3';
import zlib from 'node:zlib';
import fs from 'node:fs';

export interface MBTilesMetadata {
  minzoom: number;
  maxzoom: number;
  bounds?: [number, number, number, number];
  format: string;
}

/** Read-only MBTiles (SQLite) accessor used as the local vector tile source. */
export class MBTiles {
  private db: Database.Database;
  private tileStmt: Database.Statement;
  readonly metadata: MBTilesMetadata;

  constructor(filePath: string) {
    if (!fs.existsSync(filePath)) {
      throw new Error(
        `MBTiles file not found: ${filePath}. ` +
          `Generate one with: docker compose -f docker-compose.selfhosted.yml run --rm ingest`
      );
    }
    this.db = new Database(filePath, { readonly: true, fileMustExist: true });
    this.tileStmt = this.db.prepare(
      'SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?'
    );

    const meta: Record<string, string> = {};
    for (const row of this.db.prepare('SELECT name, value FROM metadata').all() as {
      name: string;
      value: string;
    }[]) {
      meta[row.name] = row.value;
    }
    const bounds = meta.bounds
      ? (meta.bounds.split(',').map(Number) as [number, number, number, number])
      : undefined;
    this.metadata = {
      minzoom: Number(meta.minzoom ?? 0),
      maxzoom: Number(meta.maxzoom ?? 14),
      bounds,
      format: meta.format ?? 'pbf',
    };
  }

  /** Returns a decompressed tile, or null when absent. y is XYZ (flipped to TMS internally). */
  getTile(z: number, x: number, y: number): Buffer | null {
    const tmsY = (1 << z) - 1 - y;
    const row = this.tileStmt.get(z, x, tmsY) as { tile_data: Buffer } | undefined;
    if (!row) return null;
    const data = row.tile_data;
    if (data.length > 1 && data[0] === 0x1f && data[1] === 0x8b) {
      return zlib.gunzipSync(data);
    }
    return data;
  }
}
