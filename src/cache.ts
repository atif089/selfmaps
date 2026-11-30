/**
 * LRU of buffers bounded by total bytes (keys included) rather than entry count, so its
 * memory use is known up front. A budget of 0 disables it: nothing is kept.
 */
export class ByteLru {
  private map = new Map<string, Buffer>();
  private total = 0;

  /** Keys count too, so many empty entries cannot grow the map for free. */
  private static cost(key: string, data: Buffer): number {
    return key.length + data.length;
  }

  constructor(private maxBytes: number) {}

  get bytes(): number {
    return this.total;
  }

  get entries(): number {
    return this.map.size;
  }

  get(key: string): Buffer | undefined {
    const hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      this.map.set(key, hit); // refresh recency
    }
    return hit;
  }

  set(key: string, data: Buffer): void {
    const old = this.map.get(key);
    if (old) {
      this.total -= ByteLru.cost(key, old);
      this.map.delete(key);
    }
    const cost = ByteLru.cost(key, data);
    if (cost > this.maxBytes) return;
    this.map.set(key, data);
    this.total += cost;
    for (const [k, v] of this.map) {
      if (this.total <= this.maxBytes) break;
      this.map.delete(k);
      this.total -= ByteLru.cost(k, v);
    }
  }
}

/**
 * Reads a fetch response body, giving up as soon as it exceeds `maxBytes`
 * (returns null) instead of buffering whatever the remote server sends.
 */
export async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}
