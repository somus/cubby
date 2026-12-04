// Opt-in attachment linking is planned entirely in memory before any Share or Email mutation.
import {
  assembleOutgoing,
  classifyParts,
  concatBytes,
  encodePartBlobId,
  messageBounds,
  parseStructured,
  partText,
  scanMessage,
  splitHeaderFields,
} from "@cubby/mime";
import type { HeaderField } from "@cubby/mime";
import type { BodyPart } from "@cubby/model";
import { Result } from "@cubby/result";
import { MAX_SEND_SIZE } from "@cubby/store";
import type { ShareInput } from "@cubby/store";

import { attachmentsFitting } from "../core/buffered";
import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { BlobAccess, MethodContext } from "../core/types";
import { wire } from "./common";
import { planShare, shareUrl } from "./share";

/**
 * Room a sent message keeps beside its attachments: the header block, the part headers and
 * boundaries, and text up to about 64 KiB. A send at the advertised cap with more text can still
 * fail `tooLarge`, which RFC 8621 §1.3.1 allows ("MAY still reject").
 */
const SEND_TEXT_RESERVE = 64 * 1024;
/**
 * The Session's RFC 8621 `maxSizeAttachmentsPerEmail`: the most unencoded attachment bytes that
 * still fit `MAX_SEND_SIZE` once base64-encoded as the MIME builder writes them (4 characters per 3
 * bytes, in 76-character lines ending CRLF), leaving `SEND_TEXT_RESERVE`: the whole lines, then a
 * last line of what is left. Drafts may be larger (`draftAttachmentLimit`); only sending is capped.
 */
export const MAX_SEND_ATTACHMENTS = attachmentsFitting(
  MAX_SEND_SIZE,
  SEND_TEXT_RESERVE
);
/** The start of a draft a submission reads to find where its body begins. */
const HEADER_PROBE = 64 * 1024;
const SHARE_DAYS = 30;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface RewritePlan {
  /** The bytes to send: no Bcc, no platform headers. */
  raw: Uint8Array;
  /** With a rewrite, the replacement Email: the draft's header block (Bcc kept) over the new body. */
  stored: Uint8Array | null;
  shares: ShareInput[];
}

/** The SetError for a message over the send limit. */
export const sendTooLarge = (): JmapError =>
  jmapError("tooLarge", "assembled MIME exceeds the send limit", {
    maxSize: MAX_SEND_SIZE,
  });

/**
 * Whether a stored draft is certainly over the send limit, from its size and its first 64 KiB:
 * assembly sends the body unchanged, so a body longer than `MAX_SEND_SIZE` fits only through the
 * rewrite. A header block that does not end within the probe answers false, and the whole draft is
 * then read and judged as before.
 */
export const bodyOverSendLimit = async (
  blobs: BlobAccess,
  hash: string,
  size: number
): Promise<boolean> => {
  if (size <= MAX_SEND_SIZE) {
    return false;
  }
  const probe = await blobs.readRange(hash, 0, Math.min(size, HEADER_PROBE));
  if (!probe) {
    return false;
  }
  // A blank line strictly inside the probe ends the header block, as it does in the whole draft.
  const { bodyStart } = messageBounds(probe);
  return bodyStart < probe.length && size - bodyStart > MAX_SEND_SIZE;
};

const base64 = (bytes: Uint8Array): string => {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    chunks.push(
      String.fromCodePoint(...bytes.subarray(offset, offset + 16_384))
    );
  }
  return btoa(chunks.join("")).replaceAll(/.{1,76}/gu, "$&\r\n");
};

const html = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const leaves = (part: BodyPart): BodyPart[] =>
  part.subParts ? part.subParts.flatMap(leaves) : [part];

const multipartChildHeaders = (
  source: Uint8Array,
  bodyStart: number,
  boundary: string
): HeaderField[] => {
  const headerEnd =
    bodyStart >= 2 && source[bodyStart - 2] === 0x0d
      ? bodyStart - 2
      : bodyStart - 1;
  const marker = encoder.encode(`--${boundary}`);
  let lineEnd = headerEnd;
  while (lineEnd > 0) {
    let contentEnd = lineEnd;
    if (source[contentEnd - 1] === 0x0a) {
      contentEnd -= 1;
    }
    if (source[contentEnd - 1] === 0x0d) {
      contentEnd -= 1;
    }
    let lineStart = contentEnd;
    while (lineStart > 0 && source[lineStart - 1] !== 0x0a) {
      lineStart -= 1;
    }
    const line = source.subarray(lineStart, contentEnd);
    const isBoundary =
      line.length >= marker.length &&
      marker.every((byte, i) => line[i] === byte) &&
      line
        .subarray(marker.length)
        .every((byte) => byte === 0x20 || byte === 0x09);
    if (isBoundary) {
      return splitHeaderFields(
        decoder.decode(source.subarray(lineEnd, headerEnd))
      );
    }
    lineEnd = lineStart;
  }
  return [];
};

const quotedParameter = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const multipartHeaders = (
  fields: readonly HeaderField[],
  type: string,
  boundary: string
): string => {
  const contentType = fields.findLast((field) => field.name === "content-type");
  const { params } = parseStructured(contentType?.value ?? "");
  params.delete("boundary");
  const preserved = fields
    .filter(
      (field) =>
        field.name?.startsWith("content-") === true &&
        field.name !== "content-type"
    )
    .map((field) => field.raw.trimEnd());
  const suffix = [...params]
    .map(([name, value]) => `; ${name}=${quotedParameter(value)}`)
    .join("");
  preserved.push(
    `Content-Type: ${type}${suffix}; boundary=${quotedParameter(boundary)}`
  );
  return preserved.join("\r\n");
};

const linkBlock = (
  ctx: MethodContext,
  shares: ShareInput[],
  isHtml: boolean
): string => {
  const links = shares.map((share) => {
    const detail = `${share.name} (${share.size} bytes, expires ${new Date(share.expiresAt).toISOString()})`;
    const url = shareUrl(ctx, share);
    return isHtml
      ? `<li><a href="${html(url)}">${html(detail)}</a></li>`
      : `${detail}: ${url}`;
  });
  return isHtml
    ? `<p>Attachments:</p><ul>${links.join("")}</ul>`
    : `\r\n\r\nAttachments:\r\n${links.join("\r\n")}\r\n`;
};

/** What every rendering of one draft reads from it and from its assembled send bytes. */
interface Draft {
  scan: ReturnType<typeof scanMessage>;
  /** The parts shown as the text and HTML bodies, which the links are appended to. */
  bodyIds: ReadonlySet<string>;
  /** The draft's own header block, Bcc included. */
  own: readonly HeaderField[];
  /** The Message-ID and Date assembly added. */
  added: readonly HeaderField[];
}

/**
 * Rebuilds the MIME tree, preserving each retained leaf's headers and encoded content, under
 * the draft's header block. The result is the replacement Email; the send bytes are assembled
 * from it.
 */
const render = (
  ctx: MethodContext,
  source: Uint8Array,
  draft: Draft,
  removed: Map<string, ShareInput>
): Uint8Array => {
  const { added, bodyIds, own, scan } = draft;
  const shares = [...removed.values()];
  let sequence = 0;
  const boundarySeed = crypto.randomUUID();
  const entity = (
    part: BodyPart,
    fields: readonly HeaderField[]
  ): Uint8Array | null => {
    if (part.partId !== null && removed.has(part.partId)) {
      return null;
    }
    if (part.subParts) {
      const originalType = fields.findLast(
        (field) => field.name === "content-type"
      );
      const originalBoundary = parseStructured(
        originalType?.value ?? ""
      ).params.get("boundary");
      const children = part.subParts
        .map((child) =>
          entity(
            child,
            originalBoundary
              ? multipartChildHeaders(source, child.offset, originalBoundary)
              : []
          )
        )
        .filter((p): p is Uint8Array => p !== null);
      if (children.length === 0) {
        return null;
      }
      sequence += 1;
      const boundary = `cubby-${boundarySeed}-${sequence}`;
      return concatBytes([
        encoder.encode(
          `${multipartHeaders(fields, part.type, boundary)}\r\n\r\n`
        ),
        ...children.flatMap((child) => [
          encoder.encode(`--${boundary}\r\n`),
          child,
          encoder.encode("\r\n"),
        ]),
        encoder.encode(`--${boundary}--\r\n`),
      ]);
    }
    const append =
      part.partId !== null &&
      bodyIds.has(part.partId) &&
      (part.type === "text/plain" || part.type === "text/html");
    // The top-level envelope headers are emitted separately below.
    const headers = fields
      .filter(
        (f) =>
          f.name?.startsWith("content-") &&
          !(
            append &&
            (f.name === "content-type" ||
              f.name === "content-transfer-encoding")
          )
      )
      .map((f) => f.raw.trimEnd())
      .join("\r\n");
    if (append) {
      const content =
        partText(source, part) +
        linkBlock(ctx, shares, part.type === "text/html");
      return encoder.encode(
        `${headers ? `${headers}\r\n` : ""}Content-Type: ${part.type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(encoder.encode(content))}`
      );
    }
    return concatBytes([
      encoder.encode(`${headers}\r\n\r\n`),
      source.subarray(part.offset, part.offset + part.length),
    ]);
  };
  let body =
    entity(scan.root, scan.fields) ??
    encoder.encode("Content-Type: text/plain; charset=utf-8\r\n\r\n");
  if (bodyIds.size === 0) {
    const boundary = `cubby-${boundarySeed}-links`;
    body = concatBytes([
      encoder.encode(
        `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(encoder.encode(linkBlock(ctx, shares, false)))}\r\n--${boundary}\r\n`
      ),
      body,
      encoder.encode(`\r\n--${boundary}--\r\n`),
    ]);
  }
  const outer = [...own, ...added].map((f) => f.raw.trimEnd()).join("\r\n");
  return concatBytes([encoder.encode(`${outer}\r\n`), body]);
};

const outgoing = (
  stored: Uint8Array,
  messageId: string,
  releaseDate: string | null
): Uint8Array => {
  const bounds = messageBounds(stored);
  return assembleOutgoing(
    stored.subarray(0, bounds.headerEnd),
    stored.subarray(bounds.bodyStart),
    releaseDate === null
      ? { messageId }
      : { date: releaseDate, messageId, replaceDate: true }
  ).raw;
};

export const planSubmissionRewrite = (
  ctx: MethodContext,
  input: {
    assembled: Uint8Array;
    enabled: boolean;
    hash: string;
    messageId: string;
    /** A held send's Date, which replaces the draft's in the send bytes only. */
    releaseDate: string | null;
    source: Uint8Array;
  }
): Result<RewritePlan, JmapError> => {
  const { assembled, enabled, hash, messageId, releaseDate, source } = input;
  if (assembled.length <= MAX_SEND_SIZE) {
    return Result.ok({ raw: assembled, shares: [], stored: null });
  }
  if (!enabled) {
    return Result.err(sendTooLarge());
  }
  if (!ctx.blobs?.copyToShare || !ctx.shareBaseUrl) {
    return Result.err(
      jmapError(
        "serverFail",
        "Share copying and a canonical Share origin are required for attachment linking"
      )
    );
  }
  const scan = scanMessage(source);
  const bodies = classifyParts(scan.root);
  const attachments = new Set(bodies.attachments);
  const own = scan.fields.filter((f) => !f.name?.startsWith("content-"));
  const names = new Set(own.map((f) => f.name));
  const draft: Draft = {
    added: scanMessage(assembled).fields.filter(
      (f) =>
        (f.name === "message-id" || f.name === "date") && !names.has(f.name)
    ),
    bodyIds: new Set([...bodies.textBody, ...bodies.htmlBody]),
    own,
    scan,
  };
  const candidates = leaves(scan.root)
    .filter((p) => p.partId !== null && attachments.has(p.partId))
    .toSorted((a, b) => b.size - a.size);
  const expiresAt = new Date(ctx.now() + SHARE_DAYS * 86_400_000).toISOString();
  const removed = new Map<string, ShareInput>();
  for (const part of candidates) {
    const share = planShare(
      ctx,
      {
        blobId: encodePartBlobId(hash, part),
        expiresAt,
        name: part.name ?? "attachment",
        type: part.type,
      },
      part.size
    );
    if (share.isErr()) {
      return share;
    }
    removed.set(part.partId ?? "", share.value);
    if (
      ctx.store.listShares().length + removed.size >
        ctx.store.settings().shareLimit ||
      ctx.store.usedBytes() +
        [...removed.values()].reduce((n, s) => n + s.size, 0) >
        ctx.store.settings().quotaSoftBytes
    ) {
      return Result.err(jmapError("overQuota"));
    }
    const stored = render(ctx, source, draft, removed);
    const raw = outgoing(stored, messageId, releaseDate);
    if (raw.length <= MAX_SEND_SIZE) {
      return Result.ok({ raw, shares: [...removed.values()], stored });
    }
  }
  return Result.err(sendTooLarge());
};

/**
 * Records each Share row, then copies its bytes. `created` collects the ids recorded so far,
 * so the caller can destroy them when the copy or the later commit fails.
 */
export const commitRewriteShares = async (
  ctx: MethodContext,
  plan: RewritePlan,
  created: string[]
): Promise<Result<void, JmapError>> => {
  for (const share of plan.shares) {
    if (!ctx.blobs?.copyToShare) {
      return Result.err(
        jmapError("serverFail", "Share copying is not configured")
      );
    }
    const result = wire(ctx.store.createShare(share));
    if (result.isErr()) {
      return result;
    }
    created.push(share.id);
    // oxlint-disable-next-line no-await-in-loop -- a failure must stop before the next Share is created
    await ctx.blobs.copyToShare(share.blobHash, share.token, {
      name: share.name,
      shareId: share.id,
      size: share.size,
      type: share.type,
    });
  }
  return Result.ok();
};
