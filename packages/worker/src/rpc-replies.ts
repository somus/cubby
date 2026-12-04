// Completed RPC replies, kept briefly so a lost reply can be replayed on a fresh connection.
// Pending executions live separately in rpc-join.ts and are never evicted by these bounds.
const KEEP_MS = 30_000;
const MAX_KEPT = 256;
const MAX_BYTES = 8 * 1024 * 1024;

interface KeptReply {
  at: number;
  bytes: number;
  value: unknown;
}

/** Count a container and its keys before adding children that can still fit in the budget. */
const containerSize = (
  value: object,
  pending: unknown[],
  remaining: number
): number => {
  const values = Array.isArray(value) ? value : Object.values(value);
  let bytes = 80 + 16 * values.length;
  if (!Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      bytes += 32 + 2 * key.length;
    }
  }
  if (bytes <= remaining) {
    for (const child of values) {
      pending.push(child);
    }
  }
  return bytes;
};

/**
 * Conservative retained size of plain RPC data: UTF-16 strings and property names, 80 bytes per
 * container, 16 per slot and 32 per string, matching the parsed-import memory accounting. Shared
 * objects count once. Stop counting once the reply cannot fit, without serializing another copy.
 */
const retainedSize = (value: unknown): number => {
  let bytes = 0;
  const seen = new WeakSet<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0 && bytes <= MAX_BYTES) {
    const next = pending.pop();
    if (typeof next === "string") {
      bytes += 32 + 2 * next.length;
      continue;
    }
    if (typeof next !== "object" || next === null || seen.has(next)) {
      continue;
    }
    seen.add(next);
    bytes += containerSize(next, pending, MAX_BYTES - bytes);
  }
  return bytes;
};

/** A per-object, byte-bounded cache of completed replies; replay is best effort under pressure. */
export class RpcReplies {
  readonly #kept = new Map<string, KeptReply>();
  #bytes = 0;

  get(key: string): KeptReply | undefined {
    this.#sweep();
    return this.#kept.get(key);
  }

  keep(key: string, value: unknown): void {
    // Include the entry, key and scalar result overhead as well as the reply's object graph.
    const bytes = 128 + 2 * key.length + retainedSize(value);
    if (bytes > MAX_BYTES) {
      return;
    }
    this.#kept.set(key, { at: Date.now(), bytes, value });
    this.#bytes += bytes;
    this.#sweep();
  }

  #sweep(): void {
    const now = Date.now();
    for (const [key, reply] of this.#kept) {
      if (
        now - reply.at < KEEP_MS &&
        this.#kept.size <= MAX_KEPT &&
        this.#bytes <= MAX_BYTES
      ) {
        return;
      }
      this.#kept.delete(key);
      this.#bytes -= reply.bytes;
    }
  }
}
