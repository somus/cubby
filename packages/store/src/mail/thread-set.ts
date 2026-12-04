// The Threads already in a collapsed header-scan result.

/** Thread ids a collapsed scan holds in a Set before it switches to one bit per Thread id. */
const THREAD_SET_LIMIT = 4096;

/**
 * The Threads already in a collapsed result. A Set while it is small, so a page that fills early
 * costs little; past THREAD_SET_LIMIT, one bit per Thread id up to the highest ever allocated (ids
 * are never reused, so an Account that received 20M messages holds 2.5 MB however many it kept).
 */
export class ThreadSet {
  private small: Set<number> | null = new Set();
  private bits: Uint8Array | null = null;
  private readonly highest: () => number;
  private readonly limit: number;

  /** `highest` reads the highest Thread id, once, when the Set outgrows `limit`. */
  constructor(highest: () => number, limit = THREAD_SET_LIMIT) {
    this.highest = highest;
    this.limit = limit;
  }

  /** Adds `id`; false when it was already there. */
  add(id: number): boolean {
    if (this.small !== null) {
      if (this.small.has(id)) {
        return false;
      }
      this.small.add(id);
      if (this.small.size > this.limit) {
        const bits = new Uint8Array(Math.floor(this.highest() / 8) + 1);
        this.bits = bits;
        for (const held of this.small) {
          ThreadSet.set(bits, held);
        }
        this.small = null;
      }
      return true;
    }
    const bits = this.bits ?? new Uint8Array(0);
    const mask = 2 ** (id % 8);
    if (Math.floor((bits[Math.floor(id / 8)] ?? 0) / mask) % 2 === 1) {
      return false;
    }
    ThreadSet.set(bits, id);
    return true;
  }

  private static set(bits: Uint8Array, id: number): void {
    const byte = Math.floor(id / 8);
    bits[byte] = (bits[byte] ?? 0) + 2 ** (id % 8);
  }
}
