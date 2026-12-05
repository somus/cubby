/* oxlint-disable no-await-in-loop, max-statements, complexity -- uploads, imports and Mailbox creation are sequential so the CLI follows the server's pace */
// `account push-mbox` / `account push-maildir`: upload each message, then Email/import in batches of 50.
import type { MailboxRole } from "@cubby/model";
import { Result } from "@cubby/result";
import { z } from "zod";

import type { CliProblem, Profile } from "./client";
import { gmailFolder, takeoutPlacement } from "./gmail";
import {
  CUBBY_EXT,
  CORE,
  httpProblem,
  jmapClient,
  methodError,
} from "./jmap-client";
import type { JmapRuntime, Mailbox, Session } from "./jmap-client";
import type { SourceMessage } from "./mail-source";

const IMPORT_BATCH = 50;
/** An Email/import response's `notCreated`. */
const SetErrors = z.record(
  z.string(),
  z
    .object({
      description: z.string().optional(),
      existingId: z.string().optional(),
      type: z.string(),
    })
    .passthrough()
);
/** What Email/import answered for a batch. */
interface ImportAnswer {
  created: Record<string, unknown>;
  notCreated: z.infer<typeof SetErrors>;
}
/**
 * Email/import attempts of a creation the server answers `rateLimit`: a message over its buffered
 * limit that it could not prepare this time, or an R2 fault. Past them it is reported as failed.
 */
const RATE_LIMIT_ATTEMPTS = 3;
/** The wait before the next attempt: 5 s, then 10 s. */
const rateLimitDelay = (attempt: number): number => 5000 * 2 ** (attempt - 1);
/**
 * The server's buffered limit: a larger message is streamed in the import's preparation, so it
 * goes in an Email/import call of its own, given the server's bound on such a call.
 */
const BUFFERED_LIMIT = 16 * 1024 * 1024;
/**
 * The largest message the server parses behind another in one request (ADR 0047): at its most
 * parts, HTML and text, a larger one's bound passes the request's 34 MiB of parse bytes, so the
 * server takes it only as a request's first. It goes in an Email/import call of its own.
 */
const SHARED_LIMIT = 10_153_984;
/**
 * The server's bound on one Email/import of a message over the buffered limit, beyond the client's
 * timeout (ADR 0016, docs/adr/0016-import-bounds.md): up to 30 s waiting for the Account's import
 * lease, the preparation's 20 s, and the streamed message's own deadline of 20 s plus its size
 * at 1 MB/s.
 */
const largeImportMs = (size: number): number =>
  30_000 + 20_000 + 20_000 + Math.ceil(size / 1000);
/**
 * The slowest upstream an upload is given time for, in bytes per millisecond (250 KB/s): an upload
 * may take `--timeout` plus its size at this rate, so a large message on a slow link is not cut off
 * at the same point on every rerun.
 */
const UPLOAD_FLOOR = 250;

export type PushRuntime = JmapRuntime;

export interface PushReport {
  accountId: string;
  read: number;
  imported: number;
  duplicates: number;
  /** Duplicates whose Mailbox was added to the Email already imported (a label of the same message). */
  merged: number;
  skipped: { message: string; reason: string; size?: number }[];
  failed: { message: string; type: string; description?: string }[];
  stopped?: string;
}

/** Folder names for a Takeout label's role when the Account lacks the role Mailbox. */
const ROLE_FOLDERS: Record<MailboxRole, string> = {
  archive: "Archive",
  drafts: "Drafts",
  inbox: "INBOX",
  junk: "Spam",
  sent: "Sent",
  trash: "Trash",
};

const stopProblem = (message: string, report: PushReport): CliProblem => ({
  code: "pushStopped",
  details: report,
  message,
  status: 507,
});

/** The largest message the server imports: `maxSizeImport` (ADR 0047), else `maxSizeUpload`. */
const importLimitOf = ({ capabilities }: Session): number =>
  capabilities[CUBBY_EXT]?.maxSizeImport ?? capabilities[CORE].maxSizeUpload;

/**
 * Pushes messages into an Account: reads the Session for the largest message the server imports
 * (`urn:cubby:ext` `maxSizeImport`, else `maxSizeUpload`), resolves or creates Mailboxes by path,
 * uploads each message to `/jmap/upload/{accountId}` and imports them with `Email/import`, 50 per
 * call. Stops on `overQuota`. Larger messages are skipped, not uploaded, and reported. Creations
 * answered `rateLimit` are sent again at once while a call imports some, and after a backoff when
 * one imports none, `RATE_LIMIT_ATTEMPTS` such calls in all, then reported as failed.
 */
export const pushMessages = async (
  profile: Profile,
  accountId: string,
  source: (maxSize: number) => AsyncIterable<SourceMessage>,
  runtime: PushRuntime = {}
): Promise<Result<PushReport, CliProblem>> => {
  const client = jmapClient(profile, runtime);
  const { api } = client;
  const report: PushReport = {
    accountId,
    duplicates: 0,
    failed: [],
    imported: 0,
    merged: 0,
    read: 0,
    skipped: [],
  };
  const session = await client.session(accountId);
  if (session.isErr()) {
    return session;
  }
  const { account } = session.value;
  if (account.isReadOnly) {
    return Result.err({
      code: "forbidden",
      message: `This credential has no writable Grant on Account ${accountId}; push needs member or admin`,
      status: 403,
    });
  }
  const maxSize = importLimitOf(session.value.session);

  const listed = await client.mailboxes(accountId);
  if (listed.isErr()) {
    return listed;
  }
  const mailboxes: Mailbox[] = [...listed.value];
  const resolved = new Map<string, Mailbox>();

  /** Finds or creates the Mailbox at `folder` (path segments); `INBOX` resolves to the inbox role. */
  const resolveMailbox = async (
    folder: string[]
  ): Promise<Result<Mailbox, CliProblem>> => {
    const key = folder.join("/");
    const cached = resolved.get(key);
    if (cached) {
      return Result.ok(cached);
    }
    let parent: Mailbox | undefined;
    for (const [index, segment] of folder.entries()) {
      const parentId = parent?.id ?? null;
      const inbox =
        index === 0 && segment.toUpperCase() === "INBOX"
          ? mailboxes.find((mailbox) => mailbox.role === "inbox")
          : undefined;
      const existing =
        inbox ??
        mailboxes.find(
          (mailbox) =>
            mailbox.name === segment && (mailbox.parentId ?? null) === parentId
        );
      if (existing) {
        parent = existing;
        continue;
      }
      const created = await api([
        [
          "Mailbox/set",
          {
            accountId,
            create: { new: { name: segment, parentId } },
          },
          "c",
        ],
      ]);
      if (created.isErr()) {
        return created;
      }
      const [result] = created.value;
      const id = z
        .object({ created: z.object({ new: z.object({ id: z.string() }) }) })
        .safeParse(result?.[0] === "Mailbox/set" ? result[1] : null);
      if (!id.success) {
        const notCreated = z
          .object({
            notCreated: z.object({
              new: z.object({
                description: z.string().optional(),
                type: z.string(),
              }),
            }),
          })
          .safeParse(result?.[1]);
        return Result.err(
          notCreated.success
            ? {
                code: notCreated.data.notCreated.new.type,
                message: `Cannot create Mailbox ${folder.slice(0, index + 1).join("/")}: ${notCreated.data.notCreated.new.description ?? notCreated.data.notCreated.new.type}`,
                status: 502,
              }
            : methodError(result, "Mailbox/set")
        );
      }
      const mailbox: Mailbox = {
        id: id.data.created.new.id,
        name: segment,
        parentId,
        role: null,
      };
      mailboxes.push(mailbox);
      runtime.progress?.(
        `Created Mailbox ${folder.slice(0, index + 1).join("/")}`
      );
      parent = mailbox;
    }
    if (!parent) {
      return Result.err({
        code: "invalidArguments",
        message: "Empty Mailbox path",
        status: 400,
      });
    }
    resolved.set(key, parent);
    return Result.ok(parent);
  };

  interface Placement {
    mailboxes: Mailbox[];
    keywords: string[];
    merge: boolean;
  }

  /** The role Mailbox, or else the Mailbox at `fallback` (created as any folder). */
  const roleOr = (
    role: string,
    fallback: string[]
  ): Promise<Result<Mailbox, CliProblem>> => {
    const mailbox = mailboxes.find((candidate) => candidate.role === role);
    return mailbox
      ? Promise.resolve(Result.ok(mailbox))
      : resolveMailbox(fallback);
  };

  /** A Takeout message by its labels (`takeoutPlacement`); a missing role falls back to the label's name. */
  const placeByLabels = async (
    message: SourceMessage,
    labels: readonly string[]
  ): Promise<Result<Placement, CliProblem>> => {
    const placement = takeoutPlacement(labels);
    const placed: Mailbox[] = [];
    for (const role of placement.roles) {
      const mailbox = await roleOr(role, [ROLE_FOLDERS[role]]);
      if (mailbox.isErr()) {
        return mailbox;
      }
      placed.push(mailbox.value);
    }
    for (const folder of placement.paths) {
      const mailbox = await resolveMailbox(folder);
      if (mailbox.isErr()) {
        return mailbox;
      }
      placed.push(mailbox.value);
    }
    const keywords = new Set([...message.keywords, ...placement.keywords]);
    if (placement.unread) {
      keywords.delete("$seen");
    }
    return Result.ok({
      keywords: [...keywords].toSorted(),
      mailboxes: [...new Map(placed.map((m) => [m.id, m])).values()],
      merge: true,
    });
  };

  /**
   * Where a message goes: a Takeout message by its labels; Gmail's system folders to their role
   * Mailbox (a missing role falls back to a folder by path); anything else to the Mailbox at its
   * path. `merge` says whether a duplicate adds this placement to the Email already imported; a copy
   * in a Gmail view (All Mail, Starred, Important) adds nothing, since the message's real folders
   * carry its labels.
   */
  const place = async (
    message: SourceMessage
  ): Promise<Result<Placement, CliProblem>> => {
    if (message.gmailLabels !== undefined) {
      return placeByLabels(message, message.gmailLabels);
    }
    const gmail = gmailFolder(message.folder);
    const mailbox = gmail
      ? await roleOr(gmail.role, message.folder)
      : await resolveMailbox(message.folder);
    return mailbox.map((value) => ({
      keywords: message.keywords,
      mailboxes: [value],
      merge: gmail?.view !== true,
    }));
  };

  interface Pending extends Placement {
    message: SourceMessage;
    blobId: string;
  }
  /** A creation answered `rateLimit`, with that answer. */
  interface Limited {
    key: string;
    item: Pending;
    failure: z.infer<typeof SetErrors>[string];
  }
  let batch: Pending[] = [];

  /**
   * Adds each duplicate's Mailbox to the Email already imported, in one Email/set. Trash and Junk
   * are never added: either would collapse the Email out of every other Mailbox (ADR 0011,
   * docs/adr/0011-no-stored-all-mail-mailbox.md), and a live copy elsewhere outranks a stale one in
   * Trash or Junk.
   */
  const merge = async (
    duplicates: { item: Pending; existingId: string }[]
  ): Promise<Result<void, CliProblem>> => {
    const update: Record<string, Record<string, boolean>> = {};
    const labels = new Map<string, string[]>();
    for (const { item, existingId } of duplicates) {
      const added = item.mailboxes.filter(
        (mailbox) => mailbox.role !== "trash" && mailbox.role !== "junk"
      );
      if (!item.merge || added.length === 0) {
        continue;
      }
      update[existingId] = {
        ...update[existingId],
        ...Object.fromEntries(
          added.map((mailbox) => [`mailboxIds/${mailbox.id}`, true])
        ),
      };
      labels.set(existingId, [
        ...(labels.get(existingId) ?? []),
        item.message.label,
      ]);
    }
    if (labels.size === 0) {
      return Result.ok();
    }
    const set = await api([["Email/set", { accountId, update }, "u"]]);
    if (set.isErr()) {
      return set;
    }
    const [name, args] = set.value[0] ?? ["", {} as Record<string, unknown>];
    if (name !== "Email/set") {
      return Result.err(methodError(set.value[0], "Email/set"));
    }
    const notUpdated = z
      .record(
        z.string(),
        z
          .object({ description: z.string().optional(), type: z.string() })
          .passthrough()
      )
      .safeParse(args.notUpdated ?? {});
    for (const [id, messages] of labels) {
      const failure = notUpdated.success ? notUpdated.data[id] : undefined;
      if (failure) {
        for (const message of messages) {
          report.failed.push({
            message,
            type: failure.type,
            ...(failure.description === undefined
              ? {}
              : { description: failure.description }),
          });
        }
      } else {
        report.merged += messages.length;
      }
    }
    return Result.ok();
  };

  /**
   * The Email/import answer for `items`, keyed as given, within `limitMs`; a stop or error for a
   * method error.
   */
  const importItems = async (
    items: readonly (readonly [string, Pending])[],
    limitMs: number
  ): Promise<Result<ImportAnswer, CliProblem>> => {
    const emails = Object.fromEntries(
      items.map(([key, item]) => [
        key,
        {
          blobId: item.blobId,
          keywords: Object.fromEntries(
            [
              ...item.keywords,
              ...(item.mailboxes.some((mailbox) => mailbox.role === "junk")
                ? ["$junk"]
                : []),
            ].map((keyword) => [keyword, true])
          ),
          mailboxIds: Object.fromEntries(
            item.mailboxes.map((mailbox) => [mailbox.id, true])
          ),
          ...(item.message.receivedAt === undefined
            ? {}
            : { receivedAt: item.message.receivedAt }),
        },
      ])
    );
    const imported = await api(
      [["Email/import", { accountId, emails }, "i"]],
      limitMs
    );
    if (imported.isErr()) {
      return imported;
    }
    const [name, args] = imported.value[0] ?? [
      "",
      {} as Record<string, unknown>,
    ];
    if (name !== "Email/import") {
      const error = methodError(imported.value[0], "Email/import");
      return Result.err(
        error.code === "overQuota"
          ? stopProblem(
              "The Account is over quota; free space or raise the quota, then rerun (duplicates are skipped)",
              { ...report, stopped: "overQuota" }
            )
          : error
      );
    }
    const notCreatedResult = SetErrors.safeParse(args.notCreated ?? {});
    const createdResult = z
      .record(z.string(), z.unknown())
      .safeParse(args.created ?? {});
    return Result.ok({
      created: createdResult.success ? createdResult.data : {},
      notCreated: notCreatedResult.success ? notCreatedResult.data : {},
    });
  };

  /**
   * Counts a creation the server did not import and is not asked again: a duplicate, listed in
   * `duplicates` for its Mailbox, or a failure. True when it was over quota, which stops the push.
   */
  const notImported = (
    item: Pending,
    failure: z.infer<typeof SetErrors>[string],
    duplicates: { item: Pending; existingId: string }[]
  ): boolean => {
    if (failure.type === "overQuota") {
      return true;
    }
    if (failure.type === "alreadyExists") {
      report.duplicates += 1;
      if (failure.existingId !== undefined) {
        duplicates.push({ existingId: failure.existingId, item });
      }
      return false;
    }
    report.failed.push({
      message: item.message.label,
      type: failure.type,
      ...(failure.description === undefined
        ? {}
        : { description: failure.description }),
    });
    return false;
  };

  /**
   * Counts one Email/import answer for `pending` into the report, and its duplicates into
   * `duplicates`: the creations answered `rateLimit`, with that answer, and whether one was over
   * quota.
   */
  const tally = (
    pending: readonly (readonly [string, Pending])[],
    { created, notCreated }: ImportAnswer,
    duplicates: { item: Pending; existingId: string }[]
  ): { limited: Limited[]; overQuota: boolean } => {
    const limited: Limited[] = [];
    let overQuota = false;
    for (const [key, item] of pending) {
      const failure = notCreated[key];
      if (key in created) {
        report.imported += 1;
      } else if (failure?.type === "rateLimit") {
        limited.push({ failure, item, key });
      } else {
        overQuota =
          notImported(item, failure ?? { type: "notImported" }, duplicates) ||
          overQuota;
      }
    }
    return { limited, overQuota };
  };

  /**
   * Imports `items` in calls within `limitMs` until each is settled; whether one was over quota.
   * Creations answered `rateLimit` are sent again: at once after a call that imported or settled
   * any creation (the server parses so much a request, ADR 0047), after a backoff after one that
   * settled none; after `RATE_LIMIT_ATTEMPTS` calls that settled none, those left are reported as
   * failed with the server's answer.
   */
  const settle = async (
    items: readonly Pending[],
    limitMs: number,
    duplicates: { item: Pending; existingId: string }[]
  ): Promise<Result<boolean, CliProblem>> => {
    let pending: (readonly [string, Pending])[] = items.map((item, index) => [
      `m${index}`,
      item,
    ]);
    let overQuota = false;
    let stalled = 0;
    while (pending.length > 0) {
      const answered = await importItems(pending, limitMs);
      if (answered.isErr()) {
        return answered;
      }
      const tallied = tally(pending, answered.value, duplicates);
      overQuota ||= tallied.overQuota;
      const stuck = tallied.limited.length === pending.length;
      stalled += stuck ? 1 : 0;
      if (stalled >= RATE_LIMIT_ATTEMPTS) {
        for (const { failure, item } of tallied.limited) {
          notImported(item, failure, duplicates);
        }
        break;
      }
      if (stuck) {
        await client.sleep(rateLimitDelay(stalled));
      }
      pending = tallied.limited.map(({ item, key }) => [key, item] as const);
    }
    return Result.ok(overQuota);
  };

  /** Imports `items` (`settle`), then adds each duplicate's Mailbox and reports progress. */
  const importBatch = async (
    items: readonly Pending[],
    limitMs: number
  ): Promise<Result<void, CliProblem>> => {
    if (items.length === 0) {
      return Result.ok();
    }
    const duplicates: { item: Pending; existingId: string }[] = [];
    const settled = await settle(items, limitMs, duplicates);
    if (settled.isErr()) {
      return settled;
    }
    const merged = await merge(duplicates);
    if (merged.isErr()) {
      return merged;
    }
    runtime.progress?.(
      `Read ${report.read}, imported ${report.imported}, duplicates ${report.duplicates}, merged ${report.merged}, skipped ${report.skipped.length}, failed ${report.failed.length}`
    );
    return settled.value
      ? Result.err(
          stopProblem(
            "The Account is over quota; free space or raise the quota, then rerun (duplicates are skipped)",
            { ...report, stopped: "overQuota" }
          )
        )
      : Result.ok();
  };

  /** Imports the batch of messages within the buffered limit. */
  const flush = (): Promise<Result<void, CliProblem>> => {
    const items = batch;
    batch = [];
    return importBatch(items, client.timeoutMs);
  };

  /**
   * Imports `item`: a message too large to share a request (`SHARED_LIMIT`) alone, given the
   * server's bound on one over the buffered limit, once the batch before it is imported, so order
   * holds and a stop leaves nothing uploaded unimported; any other in the batch, which is imported
   * once full.
   */
  const add = async (
    item: Pending,
    size: number
  ): Promise<Result<void, CliProblem>> => {
    if (size > SHARED_LIMIT) {
      const flushed = await flush();
      const bound = size > BUFFERED_LIMIT ? largeImportMs(size) : 0;
      return flushed.isErr()
        ? flushed
        : importBatch([item], client.timeoutMs + bound);
    }
    batch.push(item);
    return batch.length >= IMPORT_BATCH ? flush() : Result.ok();
  };

  for await (const message of source(maxSize)) {
    report.read += 1;
    if (message.skipped || message.data === undefined) {
      report.skipped.push({
        message: message.label,
        reason: `larger than the largest message the server imports (${maxSize} bytes)`,
        size: message.size,
      });
      continue;
    }
    const placed = await place(message);
    if (placed.isErr()) {
      return Result.err({ ...placed.error, details: report });
    }
    const uploaded = await client.send(
      `/jmap/upload/${encodeURIComponent(accountId)}`,
      {
        accept: "application/json",
        body: message.data,
        method: "POST",
        type: "message/rfc822",
      },
      client.timeoutMs + Math.ceil(message.data.length / UPLOAD_FLOOR)
    );
    if (uploaded.isErr()) {
      return Result.err({ ...uploaded.error, details: report });
    }
    const { body, response } = uploaded.value;
    if (!response.ok) {
      const problem = httpProblem(response.status, body);
      if (problem.code === "overQuota") {
        const flushed = await flush();
        return Result.err(
          flushed.isErr()
            ? flushed.error
            : stopProblem(
                "The Account is over quota; free space or raise the quota, then rerun (duplicates are skipped)",
                { ...report, stopped: "overQuota" }
              )
        );
      }
      if (response.status === 413) {
        report.skipped.push({
          message: message.label,
          reason: "the server refused the upload as too large",
          size: message.size,
        });
        continue;
      }
      return Result.err({ ...problem, details: report });
    }
    const blob = z.object({ blobId: z.string() }).safeParse(body);
    if (!blob.success) {
      return Result.err({
        code: "invalidResponse",
        details: report,
        message: "Upload response lacks blobId",
        status: 502,
      });
    }
    const added = await add(
      { blobId: blob.data.blobId, message, ...placed.value },
      message.data.length
    );
    if (added.isErr()) {
      return added.error.details === undefined
        ? Result.err({ ...added.error, details: report })
        : added;
    }
  }
  const flushed = await flush();
  if (flushed.isErr()) {
    return flushed.error.details === undefined
      ? Result.err({ ...flushed.error, details: report })
      : flushed;
  }
  return Result.ok(report);
};
