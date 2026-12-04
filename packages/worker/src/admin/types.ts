import type { Role } from "@cubby/model";

import type { DirectoryBackupState } from "../directory/backup";

export interface AdminRequest {
  method: string;
  resource: string;
  id?: string;
  action?: string;
  body?: unknown;
  query?: Record<string, string>;
  idempotencyKey?: string;
  clientIp?: string;
}

export interface AdminResponse {
  status: number;
  body: unknown;
}

export interface AdminProblem {
  code: string;
  message: string;
  details?: unknown;
}

export interface GrantInput {
  userId: string;
  accountId: string;
  role: Role;
}

/** What the admin service needs from the Directory DO beyond its store. */
export interface AdminServices {
  /** The Directory's own active alert conditions, read from its job state. */
  localAlerts: () => Promise<string[]>;
  /**
   * Of the conditions found now, those the alert job would raise: a condition of
   * `CONFIRMED_CONDITIONS` (`../directory/jobs.ts`) only when its last evaluation found it too.
   */
  confirmedAlerts: (found: string[]) => Promise<string[]>;
  /** The answering Directory object, for the switch routes (`./restore.ts`); absent outside it. */
  directory?: DirectoryObject;
}

/**
 * The answering Directory object's own state, and its switch steps (docs/ops/directory-switch.md).
 */
export interface DirectoryObject {
  state: () => {
    /** The name this build calls live (`DIRECTORY_NAME`). */
    name: string;
    objectId: string;
    /** Whether this object is the one `name` names. */
    live: boolean;
    frozen: boolean;
    /** Live, with the replay mark of a switch's target not yet activated. */
    awaitingActivation: boolean;
    /** The target of the switch under way from this object, until it is rolled back. */
    switching: string | null;
  };
  /** Sets or clears the freeze; setting it waits for a job run or outbox drain under way. */
  freeze: (on: boolean) => Promise<void>;
  /** Clears the replay mark, arms the alarm and drains the outbox; answers the rows left pending. */
  activate: () => Promise<number>;
  /** The switch under way from this object, saved between its steps; null clears it. */
  switchState: {
    get: () => SwitchState | undefined;
    put: (state: SwitchState | null) => void;
  };
  /** Runs one switch step, or answers null while another runs. */
  exclusive: <T>(step: () => Promise<T>) => Promise<T | null>;
}

/**
 * A switch's position between its steps (`./restore.ts`): the snapshot written a backup slice a
 * step, the target's replay a replay step a step, the live tables' digest a slice a step, then the
 * check and the post-steps, whose answer is kept for a rerun.
 */
export interface SwitchState {
  into: string;
  createdAt: number;
  /** The snapshot's R2 key. */
  from: string;
  phase: "snapshot" | "replay" | "liveDigest" | "check" | "done";
  /** The snapshot's dump, or the live digest's, while its phase runs. */
  dump: DirectoryBackupState | null;
  snapshotDigest: string | null;
  liveDigest: string | null;
  /** The switch's answer, once done. */
  answer: Record<string, unknown> | null;
}
