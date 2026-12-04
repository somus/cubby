// How `account move` and `account restore` read a move's or restore's status: a line per poll, and
// whether it ended and how.
import { Result } from "@cubby/result";
import { z } from "zod";

import type { CliProblem } from "./client";

/** A move or restore as `GET /admin/accounts/:id/move` and `.../restore` answer it. */
const moveRowSchema = z.object({
  error: z.string().nullable(),
  kind: z.string().optional(),
  options: z
    .object({
      pitr: z
        .object({
          applied: z
            .object({ emailsDropped: z.number(), sendsDropped: z.number() })
            .optional(),
          undoBookmark: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  phase: z.string(),
  progress: z
    .object({
      report: z
        .object({
          newer: z.number(),
          newerInbound: z.number(),
          recovered: z.number(),
          unreferenced: z.number(),
        })
        .optional(),
      rows: z.number(),
      stage: z.string().optional(),
      tables: z.number(),
      tablesDone: z.number(),
    })
    .nullable(),
});

const moveStatus = z.object({ move: moveRowSchema.nullable() });

const restoreStatus = z.object({ restore: moveRowSchema.nullable() });

/** A followed move or restore: whether it ended, the line to print, and the problem it ended with. */
export interface MoveLine {
  /** The move committed (it is in its grace), failed, or there is none to follow. */
  ended: boolean;
  /** Why the command ends with an error, if it does. */
  problem?: CliProblem;
  line: string;
  /** The line is printed when the command ends (how to undo a restore). */
  final?: true;
}

const INVALID_MOVE: MoveLine = {
  ended: true,
  line: "",
  problem: {
    code: "invalidResponse",
    message: "Invalid move status",
    status: 502,
  },
};

export const moveStateOf = (value: unknown): MoveLine => {
  const parsed = moveStatus.safeParse(value);
  if (!parsed.success) {
    return INVALID_MOVE;
  }
  const { move } = parsed.data;
  if (move === null) {
    return { ended: true, line: "" };
  }
  const progress = move.progress
    ? `: ${move.progress.tablesDone}/${move.progress.tables} tables, ${move.progress.rows} rows`
    : "";
  const failed = move.phase === "failed";
  return {
    ended: failed || move.phase === "grace",
    line: `${move.phase}${progress}`,
    ...(failed
      ? {
          problem: {
            code: "moveFailed",
            message: `The move failed (${move.error ?? "unknown"}); the Account stays where it was`,
            status: 409,
          },
        }
      : {}),
  };
};

/** A restore's progress, as `account restore` prints it. */
const restoreDetail = (
  progress: z.infer<typeof moveRowSchema>["progress"]
): string => {
  if (!progress) {
    return "";
  }
  const { report } = progress;
  const scanned = report
    ? `; R2 messages unreferenced ${report.unreferenced}, newer ${report.newer} (inbound ${report.newerInbound}), recovered ${report.recovered}`
    : "";
  return `: ${progress.stage ?? "copy"}, ${progress.rows} rows${scanned}`;
};

const restoreFailed = (error: string | null): MoveLine => ({
  ended: true,
  line: "",
  problem: {
    code: "restoreFailed",
    message: `The restore failed (${error ?? "unknown"}); the Account stays as it was`,
    status: 409,
  },
});

/** What a point-in-time recovery's store lacks that the Account had, as `account restore` says it. */
const recoveryLoss = (
  applied: { emailsDropped: number; sendsDropped: number } | undefined
): string =>
  applied
    ? `; the recovered store lacks ${applied.emailsDropped} Emails and ${applied.sendsDropped} queued sends the Account had`
    : "";

/** The last line of a restore that ended well: what it did and how to undo it. */
const restoredLine = (
  restore: NonNullable<z.infer<typeof restoreStatus>["restore"]>,
  accountId: string
): MoveLine => {
  const detail = restoreDetail(restore.progress);
  const pitr = restore.options?.pitr;
  return {
    ended: true,
    final: true,
    line: pitr?.undoBookmark
      ? `restored${detail}${recoveryLoss(pitr.applied)}; undo with: cubby account restore ${accountId} --bookmark ${pitr.undoBookmark}`
      : `restored${detail}; within 24 hours, undo with: cubby account restore ${accountId} --undo`,
  };
};

/** Where a restore stands; at its end, how to undo it. */
export const restoreStateOf = (value: unknown, accountId: string): MoveLine => {
  const parsed = restoreStatus.safeParse(value);
  if (!parsed.success) {
    return INVALID_MOVE;
  }
  const { restore } = parsed.data;
  if (restore === null) {
    return { ended: true, line: "" };
  }
  if (restore.phase === "failed") {
    return restoreFailed(restore.error);
  }
  if (restore.phase === "grace" || restore.phase === "restored") {
    return restoredLine(restore, accountId);
  }
  return {
    ended: false,
    line: `${restore.phase}${restoreDetail(restore.progress)}`,
  };
};

/** The command's result once the move ended. */
export const moveOutcome = (
  state: MoveLine,
  value: unknown
): Result<unknown, CliProblem> =>
  state.problem ? Result.err(state.problem) : Result.ok(value);
