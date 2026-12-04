// How a pull-import slice that failed or made no progress ends: a failure retrying will not mend
// fails the Import; anything else backs off and retries, until the failures in a row reach a bound.
// The count is of slices without progress: each slice adds one when it starts, and a commit or an
// advanced window resets it.
import { IMPORT_SLICE_RUNNING } from "@cubby/store";
import type { AccountStore, ImportView } from "@cubby/store";

import { HOUR } from "../persistence";
import { ImportFatalError } from "./source";

/**
 * Slices in a row without progress that fail the Import. The retry before the 54th slice begins a
 * little over 48 hours after the first failure: 1+2+4+8+16+32 minutes, then 47 hourly waits.
 */
const MAX_FAILURES = 54;
/** Consecutive slices the platform ended without letting their cleanup run. */
const MAX_KILLED_SLICES = 3;
/**
 * Logins in a row refused without a definite code that fail the Import and delete the credential: a
 * password revoked at a provider that names no code (Microsoft 365) is not tried for 7 days, which
 * could lock the account at the provider.
 */
const MAX_LOGIN_REFUSALS = 5;
/** The longest wait after a failed slice: a provider's hourly cap (Gmail) has passed by then. */
const MAX_BACKOFF = HOUR;

export interface Stop {
  outcome: "failed" | "retry" | "paused" | "stopped";
  next: number | null;
}

/** A slice cut short, or stopped by its budget, before it made any progress. */
export const stalled = (): Error =>
  Object.assign(new Error("the slice ended before it made any progress"), {
    stalled: true,
  });

interface FailureFields {
  responseStatus?: string;
  authenticationFailed?: boolean;
  stalled?: boolean;
}

const failureFields = (error: unknown): FailureFields =>
  typeof error === "object" && error !== null ? (error as FailureFields) : {};

/** A slice's failure as it crosses an RPC to the Account: what `failSlice` reads of it. */
export interface SliceFailure extends FailureFields {
  fatal?: { type: string; message: string };
  /** The error's message, when it was an Error. */
  message?: string;
}

export const sliceFailure = (error: unknown): SliceFailure => {
  if (error instanceof ImportFatalError) {
    return { fatal: { message: error.message, type: error.type } };
  }
  const {
    authenticationFailed,
    responseStatus,
    stalled: stuck,
  } = failureFields(error);
  return {
    ...(error instanceof Error ? { message: error.message } : {}),
    ...(authenticationFailed === undefined ? {} : { authenticationFailed }),
    ...(responseStatus === undefined ? {} : { responseStatus }),
    ...(stuck === undefined ? {} : { stalled: stuck }),
  };
};

const failureError = (failure: SliceFailure): unknown => {
  if (failure.fatal) {
    return new ImportFatalError(failure.fatal.type, failure.fatal.message);
  }
  const { message, ...fields } = failure;
  return message === undefined
    ? fields
    : Object.assign(new Error(message), fields);
};

/** The error type of a failure the job retries. */
const retryType = (error: unknown): string => {
  const {
    authenticationFailed,
    responseStatus,
    stalled: stuck,
  } = failureFields(error);
  if (authenticationFailed) {
    return "loginFailed";
  }
  if (stuck) {
    return "noProgress";
  }
  return responseStatus === undefined ? "connectionFailed" : "serverError";
};

const failed = (
  store: AccountStore,
  importId: string,
  error: { type: string; description: string },
  now: number
): Stop => {
  store
    .updateImport(importId, { error: { at: now, ...error }, status: "failed" })
    .unwrap();
  return { next: null, outcome: "failed" };
};

/** A failure retrying will not mend: the Import fails with the error's type. */
const failForGood = (
  store: AccountStore,
  importId: string,
  error: ImportFatalError,
  now: number
): Stop => {
  const hint =
    error.type === "authenticationFailed"
      ? ". Check the username and use an app password where the provider requires one"
      : "";
  return failed(
    store,
    importId,
    { description: `${error.message.slice(0, 300)}${hint}`, type: error.type },
    now
  );
};

/** Whether this failure, repeated `repeats` times in a row, ends the Import. */
const isFinal = (current: ImportView, type: string, repeats: number): boolean =>
  current.failures >= MAX_FAILURES ||
  (type === "loginFailed" && repeats >= MAX_LOGIN_REFUSALS);

export interface BeginResult {
  view: ImportView | null;
  failed: boolean;
}

/**
 * Counts the slice before it leaves the operation queue. A marker left by the previous run means
 * the platform ended it before normal failure handling; three such runs stop the Import for good.
 */
export const beginSlice = (
  store: AccountStore,
  importId: string,
  now: number
): BeginResult => {
  const current = store.getImport(importId);
  if (current?.status !== "queued" && current?.status !== "running") {
    return { failed: false, view: current };
  }
  const killed =
    current.error?.type === IMPORT_SLICE_RUNNING
      ? (current.error.repeats ?? 0) + 1
      : 0;
  if (killed >= MAX_KILLED_SLICES) {
    failed(
      store,
      importId,
      {
        description: `the platform ended ${killed} import slices before they could finish`,
        type: "noProgress",
      },
      now
    );
    return { failed: true, view: store.getImport(importId) };
  }
  const previousRepeats =
    current.error?.type === IMPORT_SLICE_RUNNING
      ? current.error.previousRepeats
      : current.error?.repeats;
  const previousType =
    current.error?.type === IMPORT_SLICE_RUNNING
      ? current.error.previousType
      : current.error?.type;
  return {
    failed: false,
    view: store
      .updateImport(importId, {
        error: {
          at: now,
          description: "an import slice is running",
          ...(previousRepeats === undefined ? {} : { previousRepeats }),
          ...(previousType === undefined ? {} : { previousType }),
          repeats: killed,
          type: IMPORT_SLICE_RUNNING,
        },
        failures: current.failures + 1,
        status: "running",
      })
      .unwrap(),
  };
};

/** Clears the kill marker only after the slice and its session ended normally. */
export const finishSlice = (store: AccountStore, importId: string): void => {
  const current = store.getImport(importId);
  if (current?.error?.type === IMPORT_SLICE_RUNNING) {
    store.updateImport(importId, { error: null }).unwrap();
  }
};

/**
 * A failure the job retries, backing off from a minute to an hour by the slices without progress
 * in a row (this one counted when it began); `isFinal` decides when it fails the Import instead.
 */
const backOff = (
  store: AccountStore,
  current: ImportView,
  error: unknown,
  now: number
): Stop => {
  const type = retryType(error);
  const previous =
    current.error?.type === IMPORT_SLICE_RUNNING
      ? {
          repeats: current.error.previousRepeats,
          type: current.error.previousType,
        }
      : current.error;
  const repeats = previous?.type === type ? (previous.repeats ?? 1) + 1 : 1;
  const description =
    error instanceof Error ? error.message.slice(0, 300) : "unknown failure";
  if (isFinal(current, type, repeats)) {
    return failed(store, current.id, { description, type }, now);
  }
  store
    .updateImport(current.id, {
      error: { at: now, description, repeats, type },
    })
    .unwrap();
  return {
    next: Math.min(
      MAX_BACKOFF,
      60_000 * 2 ** Math.max(0, current.failures - 1)
    ),
    outcome: "retry",
  };
};

/**
 * A failed slice. An `ImportFatalError` fails the Import (a definite refusal of the credentials, a
 * refused host, an unreadable credential, too many folders). Anything else backs off and retries:
 * a login refused without a definite code (a busy server, too many connections), a lost
 * connection, a `NO` or `BAD`, a slice that made no progress.
 */
export const failSlice = (
  store: AccountStore,
  importId: string,
  failure: SliceFailure,
  now: number
): Stop => {
  const error = failureError(failure);
  const current = store.getImport(importId);
  if (current?.status !== "running") {
    return current?.status === "paused" || current?.status === "paused:quota"
      ? { next: null, outcome: "paused" }
      : { next: null, outcome: "stopped" };
  }
  return error instanceof ImportFatalError
    ? failForGood(store, importId, error, now)
    : backOff(store, current, error, now);
};
