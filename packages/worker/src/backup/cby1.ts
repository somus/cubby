import { concatBytes } from "@cubby/mime";
/* oxlint-disable no-await-in-loop -- parts are uploaded in order within one bounded slice */

import { hex } from "../encoding";

/**
 * The CBY1 backup format and its streaming writer, shared by the Account and Directory backups. A
 * dump is streamed to R2 with a multipart upload and sliced across alarm runs, so a large store
 * never holds its dump in memory or starves other jobs.
 *
 * - Header: ASCII `CBY1`, one byte n, then n ASCII bytes of key id: the first 8 bytes of
 *   SHA-256(BACKUP_KEY raw bytes) in hex, so a restore can tell which key sealed it.
 * - Then frames, each `type (1 byte) | length (u32 big-endian) | body (length bytes)`:
 *   - type 1, data: body = 12-byte nonce + AES-256-GCM ciphertext and tag. The plaintext is one
 *     gzip member of JSON lines, at most `frameBytes` of UTF-8. The additional data is the UTF-8
 *     string `<scope>|<YYYY-MM-DD>|<frame index>`, frame indexes counting data frames from 0, so
 *     frames cannot be reordered, dropped from the middle or moved between scopes (an Account id,
 *     or `directory`) or days.
 *   - type 0, padding: body is zeros and carries nothing. Padding fills every multipart part except
 *     the last to exactly `partSize` bytes, which R2 requires.
 * - Frame 0 starts with the dump's header line; every other line is `{ table, row }`; the last data
 *   frame is the trailer line, which carries `end: true` and `frames`. A dump without the trailer is
 *   incomplete.
 * - A `{ table, row }` line longer than a frame is written instead as `{ table, chunk, last }`
 *   lines, one per frame and in order: `chunk` is base64 of the next bytes of the line's UTF-8 JSON
 *   (without its newline) and `last` is true on the final piece. A reader concatenates the pieces
 *   and parses them as the `{ table, row }` line.
 *
 * Frames are filled row by row up to `frameBytes`. Tables are read by keyset (rowid, or the primary
 * key of a WITHOUT ROWID table) a page at a time, never by OFFSET. A slice uploads at most
 * `partsPerSlice` parts, the closing part included, and reads at most `sliceRows` row lines and
 * `sliceBytes` of plaintext: a frame stops early at the first line that would pass either. The
 * slice's first line is always read, so a slice can pass `sliceBytes` only when that one line (at
 * most `frameBytes`, the header included) is larger. It saves its position at a part boundary and
 * yields, padding the part early when the read budget runs out. Rows of a frame that did not fit
 * the part are read again by the next slice. Because slices interleave with writes, a multi-slice
 * dump is not a point-in-time snapshot.
 *
 * The saved position names the table plan it refers to (a digest of the table names, keyset columns
 * and columns). When the plan has changed by the next slice (a deploy migrated the schema), or the
 * saved state predates plan digests, the upload is aborted and the dump restarts with a new one, so
 * a position is never applied to a different table. A slice resumed in the middle of a split row
 * restarts the same way when that row changed or was deleted meanwhile. An abort failure other than
 * a lost upload is thrown instead, so the saved state is kept and retried.
 */
type SqlValue = string | number | null;

/** The read side of either SQL seam (store or directory). */
interface SqlReader {
  exec: <T>(sql: string, ...params: SqlValue[]) => T[];
}

/** Inside a row split across frames: bytes of its line written so far, and the line's digest. */
export interface Cby1Split {
  offset: number;
  digest: string;
}

/** Where a dump stands: its upload, the parts uploaded and the next row to read. */
export interface Cby1State {
  key: string;
  date: string;
  /** When the dump started (ms); its abandonment age counts from here. */
  createdAt: number;
  uploadId: string;
  parts: { partNumber: number; etag: string }[];
  /** Data frames already uploaded. */
  frames: number;
  /** Digest of the table plan that `table` and `after` refer to. */
  plan: string;
  /** Next table index and the keyset position within it. */
  table: number;
  after: SqlValue[] | null;
  /** Set while the row after `after` is part-way written. */
  split: Cby1Split | null;
}

export interface Cby1Options {
  partSize?: number;
  /** Plaintext bytes per data frame. */
  frameBytes?: number;
  /** Parts per slice, the closing part included. */
  partsPerSlice?: number;
  /** Plaintext bytes read per slice; only a slice's first line may pass it. */
  sliceBytes?: number;
  /** Row lines (or split-row pieces) read per slice. */
  sliceRows?: number;
  /** Rows per keyset page. */
  pageRows?: number;
}

export interface TablePlan {
  name: string;
  quoted: string;
  /** Keyset columns; `rowid` for an ordinary table. */
  keys: string[];
  columns: string[];
  /** Columns written as null: secrets a backup must not hold. */
  redact?: string[];
}

/** What one kind of dump writes around the shared table stream. */
export interface Cby1Dump<S extends Cby1State> {
  /** The first field of every frame's additional data. */
  scope: string;
  tables: TablePlan[];
  /** Custom metadata of the multipart upload, for a restarted dump's new upload. */
  metadata: Record<string, string>;
  /** The state of a restarted dump: its own fields over the shared fresh position. */
  restart: (fresh: Cby1State) => S;
  /** The header line, at the start of frame 0. */
  header: (keyId: string, state: S) => unknown;
  /**
   * The trailer line, given the data frame count including the trailer's own frame and the state
   * every row frame has been folded into.
   */
  trailer: (frames: number, state: S) => unknown;
  /** Folds one data frame's row lines into the state as the frame is accepted. */
  fold?: (state: S, rows: Uint8Array) => Promise<S>;
  /** Called once every frame is uploaded, to complete (or abandon) the upload. */
  finish: (
    upload: R2MultipartUpload,
    parts: R2UploadedPart[],
    state: S
  ) => Promise<void>;
}

const PART_SIZE = 5 * 1024 * 1024;
const FRAME_BYTES = 512 * 1024;
const PARTS_PER_SLICE = 4;
const SLICE_ROWS = 50_000;
const PAGE = 100;
const FRAME_HEADER = 5;
const encoder = new TextEncoder();
const NEWLINE = encoder.encode("\n");

/** Imports `BACKUP_KEY` (base64, 256 bits) and derives its key id; a reader asks for `decrypt`. */
export const backupKey = async (
  secret: string,
  usage: "encrypt" | "decrypt" = "encrypt"
): Promise<{ key: CryptoKey; id: string }> => {
  const raw = Uint8Array.from(atob(secret), (c) => c.codePointAt(0) ?? 0);
  if (raw.length !== 32) {
    throw new Error("BACKUP_KEY must be a base64-encoded 256-bit key");
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  const id = hex(digest.subarray(0, 8));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    usage,
  ]);
  return { id, key };
};

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x80_00) {
    binary += String.fromCodePoint(...bytes.subarray(offset, offset + 0x80_00));
  }
  return btoa(binary);
};

const frame = (type: number, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(FRAME_HEADER + body.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, FRAME_HEADER);
  return out;
};

/** One gzip member of `plain`, by the runtime's native zlib. */
const gzip = async (plain: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(
      new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"))
    ).arrayBuffer()
  );

const seal = async (
  key: CryptoKey,
  plain: Uint8Array,
  aad: string
): Promise<Uint8Array> => {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData: encoder.encode(aad), iv: nonce, name: "AES-GCM" },
      key,
      await gzip(plain)
    )
  );
  const body = new Uint8Array(12 + ciphertext.length);
  body.set(nonce);
  body.set(ciphertext, 12);
  return frame(1, body);
};

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Application tables in name order, those `include` keeps, each with its keyset columns. */
export const tablePlans = (
  db: SqlReader,
  include: (name: string) => boolean = () => true,
  redact: (name: string) => string[] = () => []
): TablePlan[] =>
  db
    .exec<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
    )
    .filter(({ name }) => include(name))
    .map(({ name, sql }) => {
      const info = db.exec<{ name: string; pk: number }>(
        `PRAGMA table_info(${quote(name)})`
      );
      const keys = /WITHOUT\s+ROWID/iu.test(sql ?? "")
        ? info
            .filter((column) => column.pk > 0)
            .toSorted((a, b) => a.pk - b.pk)
            .map((column) => quote(column.name))
        : ["rowid"];
      const secret = redact(name);
      return {
        columns: info.map((column) => column.name),
        keys,
        name,
        quoted: quote(name),
        ...(secret.length > 0 ? { redact: secret } : {}),
      };
    });

/** The digest a saved position records, so a resumed slice can tell that the tables changed. */
export const planDigest = async (
  plans: readonly TablePlan[]
): Promise<string> =>
  hex(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(
        JSON.stringify(
          plans.map((plan) => [plan.name, plan.keys, plan.columns])
        )
      )
    )
  );

/** Creates a dump's multipart upload and its position at the start. */
export const openCby1 = async (
  bucket: R2Bucket,
  start: {
    key: string;
    date: string;
    createdAt: number;
    plan: string;
    metadata: Record<string, string>;
  }
): Promise<Cby1State> => {
  const upload = await bucket.createMultipartUpload(start.key, {
    customMetadata: start.metadata,
  });
  return {
    after: null,
    createdAt: start.createdAt,
    date: start.date,
    frames: 0,
    key: start.key,
    parts: [],
    plan: start.plan,
    split: null,
    table: 0,
    uploadId: upload.uploadId,
  };
};

/** When a dump started. */
export const startedAt = (state: Cby1State): number => state.createdAt;

/** One keyset row: its key values and its `{ table, row }` line as UTF-8, without the newline. */
interface KeyedRow {
  key: SqlValue[];
  line: Uint8Array;
}

/**
 * How many of the next rows of `plan` matching `where` (its SQL and parameters), up to `rows`, fit
 * `bytes` of stored values, their UTF-8 or blob lengths, at least one; their bytes; and whether
 * more rows follow them. `octet_length` takes a value's size from its record header without loading
 * it (`length(CAST(... AS BLOB))` loads every value, overflow pages included), so a page of large
 * rows is never read whole to be cut short: an `fts_docs` row may hold some 768 KiB of text.
 */
export const rowsWithin = (
  db: SqlReader,
  plan: TablePlan,
  where: { sql: string; params: SqlValue[] },
  rows: number,
  bytes: number
): { rows: number; bytes: number; more: boolean } => {
  const size = plan.columns
    .map((column) => `coalesce(octet_length(${quote(column)}), 0)`)
    .join(" + ");
  const sizes = db.exec<{ size: number }>(
    `SELECT ${size} AS size FROM ${plan.quoted} ${where.sql} ORDER BY ${plan.keys.join(", ")} LIMIT ${rows + 1}`,
    ...where.params
  );
  let taken = 0;
  let total = 0;
  for (const row of sizes.slice(0, rows)) {
    if (taken > 0 && total + row.size > bytes) {
      break;
    }
    taken += 1;
    total += row.size;
  }
  return { bytes: total, more: sizes.length > taken, rows: taken };
};

/** The next rows after `after`, at most `pageRows` and, after the first, `pageBytes` stored. */
const readPage = (
  db: SqlReader,
  plan: TablePlan,
  after: SqlValue[] | null,
  [pageRows, pageBytes]: [number, number]
): { rows: KeyedRow[]; complete: boolean } => {
  const keyList = plan.keys.join(", ");
  const alias = plan.keys.map((key, index) => `${key} AS "__k${index}"`);
  const where =
    after === null
      ? ""
      : `WHERE (${keyList}) > (${plan.keys.map(() => "?").join(", ")})`;
  const fit = rowsWithin(
    db,
    plan,
    { params: after ?? [], sql: where },
    pageRows,
    pageBytes
  );
  const rows = db
    .exec<Record<string, SqlValue>>(
      `SELECT ${alias.join(", ")}, * FROM ${plan.quoted} ${where} ORDER BY ${keyList} LIMIT ${fit.rows}`,
      ...(after ?? [])
    )
    .map((found) => {
      const row: Record<string, SqlValue> = {};
      for (const [column, value] of Object.entries(found)) {
        if (!column.startsWith("__k")) {
          row[column] = plan.redact?.includes(column) ? null : value;
        }
      }
      return {
        key: plan.keys.map((_key, index) => found[`__k${index}`] ?? null),
        line: encoder.encode(JSON.stringify({ row, table: plan.name })),
      };
    });
  return { complete: !fit.more, rows };
};

/**
 * R2 refuses a part or completion for a multipart upload it no longer has: aborted by the bucket's
 * incomplete-upload lifecycle rule (1 day) or otherwise expired. `NoSuchUpload`, R2 code 10024.
 */
export const uploadLost = (error: unknown): boolean =>
  error instanceof Error &&
  /NoSuchUpload|\b10024\b|multipart upload does not exist/iu.test(
    error.message
  );

const sizes = (options: Cby1Options): Required<Cby1Options> => {
  const partSize = options.partSize ?? PART_SIZE;
  const frameBytes = options.frameBytes ?? FRAME_BYTES;
  const partsPerSlice = options.partsPerSlice ?? PARTS_PER_SLICE;
  // A sealed frame is its gzip member (deflate grows incompressible input by a few bytes per
  // block) plus nonce, tag and frame header, and it must fit a part after the file header.
  if (Math.ceil(frameBytes * 1.01) + 1024 > partSize) {
    throw new Error("backup frameBytes too large for partSize");
  }
  return {
    frameBytes,
    pageRows: options.pageRows ?? PAGE,
    partSize,
    partsPerSlice,
    sliceBytes: options.sliceBytes ?? partsPerSlice * partSize,
    sliceRows: options.sliceRows ?? SLICE_ROWS,
  };
};

/**
 * The next piece of a row longer than a frame, with the split position after it (null after the
 * last piece), or "restart" when the row changed since its earlier pieces were written.
 */
const rowPiece = async (
  row: KeyedRow,
  table: string,
  split: Cby1Split | null,
  frameBytes: number
): Promise<{ line: Uint8Array; split: Cby1Split | null } | "restart"> => {
  const digest = hex(
    await crypto.subtle.digest(
      "SHA-256",
      concatBytes([encoder.encode(`${JSON.stringify(row.key)}\n`), row.line])
    )
  );
  if (split && split.digest !== digest) {
    return "restart";
  }
  const offset = split?.offset ?? 0;
  const overhead = encoder.encode(
    `${JSON.stringify({ chunk: "", last: false, table })}\n`
  ).length;
  const pieceBytes = Math.floor((frameBytes - overhead) / 4) * 3;
  if (pieceBytes <= 0) {
    throw new Error("backup frameBytes too small for a row piece");
  }
  const piece = row.line.subarray(offset, offset + pieceBytes);
  const end = offset + piece.length;
  const last = end >= row.line.length;
  return {
    line: encoder.encode(
      `${JSON.stringify({ chunk: base64(piece), last, table })}\n`
    ),
    split: last ? null : { digest, offset: end },
  };
};

type Position = Pick<Cby1State, "table" | "after" | "split">;

/**
 * A built frame: its plaintext, its row lines and their count, the position after it, and what it
 * spends of the slice's read budget.
 */
interface Built {
  plain: Uint8Array;
  rows: Uint8Array;
  lines: number;
  end: Position;
  read: number;
}

/**
 * A piece of a row longer than a frame spends this many times its length of a slice's read budget:
 * each piece hashes the whole row and is written base64. Runs of 768 KiB rows of CJK text took 700
 * to 750 ms at 16 MiB, about three times a run of whole rows (local workerd, 2026-10-29).
 */
const PIECE_WEIGHT = 3;

/**
 * Runs one slice of a dump. Returns the state to save, or null once every frame is uploaded and
 * `finish` has run. A slice that finds the tables (or a part-way row) changed under its position
 * aborts the upload, starts the dump again with a new one and returns the fresh state unwritten.
 */
export const streamSlice = async <S extends Cby1State>(
  db: SqlReader,
  bucket: R2Bucket,
  secret: string,
  state: S,
  dump: Cby1Dump<S>,
  options: Cby1Options = {}
): Promise<S | null> => {
  const {
    partSize,
    frameBytes,
    partsPerSlice,
    sliceBytes,
    sliceRows,
    pageRows,
  } = sizes(options);
  const { key, id: keyId } = await backupKey(secret);
  const plans = dump.tables;
  const plan = await planDigest(plans);

  const restart = async (reason: string): Promise<S> => {
    await bucket
      .resumeMultipartUpload(state.key, state.uploadId)
      .abort()
      .catch((error: unknown) => {
        // An expired upload is already gone. Any other failure keeps the saved state, and its
        // upload, for the job to retry, rather than leaving the upload behind and starting another.
        if (!uploadLost(error)) {
          throw error;
        }
      });
    console.warn(
      JSON.stringify({ outcome: "backupRestarted", reason, scope: dump.scope })
    );
    return dump.restart(
      await openCby1(bucket, {
        createdAt: startedAt(state),
        date: state.date,
        key: state.key,
        metadata: dump.metadata,
        plan,
      })
    );
  };
  if ((state as Partial<Cby1State>).plan !== plan) {
    return restart(
      (state as Partial<Cby1State>).plan === undefined
        ? "noPlan"
        : "tablesChanged"
    );
  }

  const upload = bucket.resumeMultipartUpload(state.key, state.uploadId);
  const aad = (index: number): string => `${dump.scope}|${state.date}|${index}`;

  // `committed` is the saved position; `cursor` runs ahead over frames buffered in `part`.
  let committed: S = { ...state, parts: [...state.parts] };
  let cursor: S = committed;
  let part: Uint8Array[] = [];
  let partLength = 0;
  if (state.parts.length === 0) {
    const header = concatBytes([
      encoder.encode("CBY1"),
      Uint8Array.of(keyId.length),
      encoder.encode(keyId),
    ]);
    part.push(header);
    partLength = header.length;
  }
  let uploaded = 0;
  let readBytes = 0;
  let readRows = 0;

  // The unread rest of the last page, kept across frames while the position it follows holds.
  let page: {
    table: number;
    after: string;
    rows: KeyedRow[];
    complete: boolean;
  } | null = null;
  const rowsAt = (
    table: number,
    after: SqlValue[] | null
  ): { rows: KeyedRow[]; complete: boolean } => {
    const tag = JSON.stringify(after);
    if (
      page === null ||
      page.table !== table ||
      page.after !== tag ||
      (page.rows.length === 0 && !page.complete)
    ) {
      page = {
        after: tag,
        ...readPage(db, plans[table] as TablePlan, after, [
          pageRows,
          frameBytes,
        ]),
        table,
      };
    }
    return page;
  };
  const consume = (row: KeyedRow, rest: KeyedRow[]): void => {
    if (page) {
      page = { ...page, after: JSON.stringify(row.key), rows: rest };
    }
  };

  /**
   * The next frame, "restart" when a split row changed or disappeared, "yield" when the slice's read
   * budget leaves no room for its next line, or null after the last table. Lines are taken while
   * they fit the frame and what is left of `sliceBytes` and `sliceRows`; only the slice's first
   * line (at most one frame) may pass `sliceBytes`, so that every slice makes progress.
   */
  const nextFrame = async (): Promise<Built | "restart" | "yield" | null> => {
    const lines: Uint8Array[] = [];
    let size = 0;
    let count = 0;
    let spent = false;
    const fits = (length: number): boolean => {
      spent =
        readRows + count > 0 &&
        (readRows + count >= sliceRows ||
          readBytes + size + length > sliceBytes);
      return !spent;
    };
    let at: Position = {
      after: cursor.after,
      split: cursor.split,
      table: cursor.table,
    };
    if (cursor.frames === 0 && at.table === 0 && at.after === null) {
      const header = encoder.encode(
        `${JSON.stringify(dump.header(keyId, cursor))}\n`
      );
      lines.push(header);
      size += header.length;
    }
    const first = lines.length;
    while (at.table < plans.length) {
      const table = plans[at.table] as TablePlan;
      const view = rowsAt(at.table, at.after);
      const [row, ...rest] = view.rows;
      if (!row) {
        if (!view.complete) {
          throw new Error("backup page read no rows");
        }
        if (at.split) {
          // The part-way row was deleted: its pieces so far can never be closed with `last`.
          return "restart";
        }
        at = { after: null, split: null, table: at.table + 1 };
        continue;
      }
      if (!at.split && row.line.length + 1 <= frameBytes) {
        if (
          size + row.line.length + 1 > frameBytes ||
          !fits(row.line.length + 1)
        ) {
          break;
        }
        lines.push(row.line, NEWLINE);
        size += row.line.length + 1;
        count += 1;
        consume(row, rest);
        at = { after: row.key, split: null, table: at.table };
        continue;
      }
      // A row longer than a frame: one piece per frame, in a frame of its own.
      if (size > 0) {
        break;
      }
      // A different row after the position (the split one was deleted) fails the digest too.
      const piece = await rowPiece(row, table.name, at.split, frameBytes);
      if (piece === "restart") {
        return "restart";
      }
      if (!fits(PIECE_WEIGHT * piece.line.length)) {
        break;
      }
      lines.push(piece.line);
      size += PIECE_WEIGHT * piece.line.length;
      count += 1;
      if (piece.split) {
        at = { ...at, split: piece.split };
      } else {
        consume(row, rest);
        at = { after: row.key, split: null, table: at.table };
      }
      break;
    }
    if (spent && count === 0) {
      return "yield";
    }
    if (lines.length === 0) {
      return null;
    }
    return {
      end: at,
      lines: count,
      plain: concatBytes(lines),
      read: size,
      rows: concatBytes(lines.slice(first)),
    };
  };

  const flush = async (last: boolean): Promise<void> => {
    if (!last) {
      const pad = partSize - partLength;
      part.push(frame(0, new Uint8Array(pad - FRAME_HEADER)));
      partLength = partSize;
    }
    const partNumber = committed.parts.length + 1;
    const result = await upload.uploadPart(partNumber, concatBytes(part));
    committed = {
      ...cursor,
      parts: [...committed.parts, { etag: result.etag, partNumber }],
    };
    cursor = committed;
    part = [];
    partLength = 0;
    uploaded += 1;
  };

  for (;;) {
    if (readBytes >= sliceBytes || readRows >= sliceRows) {
      // The read budget is spent: close the part early, padded, so the position can be saved.
      if (partLength > 0) {
        await flush(false);
      }
      return committed;
    }
    const built = await nextFrame();
    if (built === "restart") {
      return restart("rowChanged");
    }
    if (built === "yield") {
      if (partLength > 0) {
        await flush(false);
      }
      return committed;
    }
    if (built === null) {
      const trailer = encoder.encode(
        `${JSON.stringify(dump.trailer(cursor.frames + 1, cursor))}\n`
      );
      const sealed = await seal(key, trailer, aad(cursor.frames));
      if (partLength + sealed.length + FRAME_HEADER > partSize) {
        await flush(false);
        if (uploaded >= partsPerSlice) {
          // The closing part counts against the slice too, so it waits for the next one.
          return committed;
        }
      }
      part.push(sealed);
      partLength += sealed.length;
      cursor = { ...cursor, frames: cursor.frames + 1 };
      await flush(true);
      await dump.finish(upload, committed.parts, committed);
      return null;
    }
    const sealed = await seal(key, built.plain, aad(cursor.frames));
    if (sealed.length + FRAME_HEADER > partSize - partLength) {
      if (partLength === 0 || sealed.length + FRAME_HEADER > partSize) {
        throw new Error("backup frame larger than a multipart part");
      }
      // The pending frame is dropped and re-read after the part boundary.
      await flush(false);
      if (uploaded >= partsPerSlice) {
        return committed;
      }
      continue;
    }
    part.push(sealed);
    partLength += sealed.length;
    readBytes += built.read;
    readRows += built.lines;
    const next: S = {
      ...cursor,
      ...built.end,
      frames: cursor.frames + 1,
    };
    cursor = dump.fold ? await dump.fold(next, built.rows) : next;
  }
};
