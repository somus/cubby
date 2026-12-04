// Which outcomes of an SMTP Submission a DSN (RFC 3464) reports, from the RFC 3461 parameters kept
// in its envelope. Each recipient's deliveryStatus entry records the actions already reported
// (`reported`), so every path that settles a recipient queues one `smtp dsn` job through the store
// and no action is reported twice.

/** The job that files an SMTP Submission's due DSN into its Account's Inbox. */
export const SMTP_DSN_JOB = "smtp dsn";

/** The DSN actions (RFC 3464 §2.3.3) a Submission reports, each at most once per recipient. */
export type DsnReport = "failed" | "delayed" | "relayed";

type Notify = "SUCCESS" | "FAILURE" | "DELAY";

/** A recipient's deliveryStatus entry as an SMTP Submission keeps it. */
export interface DsnStatus {
  delivered: "queued" | "yes" | "no";
  smtpReply: string;
  reported?: DsnReport[];
}

/** One recipient's report due now, with the RFC 3461 parameters its DSN echoes. */
export interface DueReport {
  recipient: string;
  action: DsnReport;
  status: DsnStatus;
  /** ORCPT's `addr-type;address`, xtext-decoded, or null. */
  orcpt: string | null;
}

/** The DSN parameters of the whole message (RFC 3461 §4.3, §4.4). */
export interface DsnEnvelope {
  ret: "FULL" | "HDRS";
  envid: string | null;
}

/**
 * The envelope as stored, read defensively: every value comes from JSON a session wrote, and a
 * malformed one must not throw inside the transaction of the update that settles a recipient.
 */
interface SmtpEnvelope {
  mailFrom?: { parameters?: unknown };
  rcptTo?: unknown;
  nullReversePath?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A parameter's value by its keyword in any case (RFC 5321 §2.4); null when absent or not a string,
 * which is read as absent.
 */
const param = (parameters: unknown, keyword: string): string | null => {
  const value = isRecord(parameters)
    ? Object.entries(parameters).find(
        ([key]) => key.toUpperCase() === keyword
      )?.[1]
    : null;
  return typeof value === "string" ? value : null;
};

/** A stored deliveryStatus entry, or null when it is not one. */
const statusOf = (entry: unknown): DsnStatus | null => {
  if (!isRecord(entry) || typeof entry.delivered !== "string") {
    return null;
  }
  return {
    ...(entry as unknown as DsnStatus),
    reported: Array.isArray(entry.reported)
      ? (entry.reported as DsnReport[])
      : [],
    smtpReply: typeof entry.smtpReply === "string" ? entry.smtpReply : "",
  };
};

/** The parameters RCPT gave `recipient`, matched without case; undefined when none. */
const rcptParameters = (envelope: SmtpEnvelope, recipient: string): unknown => {
  const rcpts: unknown[] = Array.isArray(envelope.rcptTo)
    ? envelope.rcptTo
    : [];
  const lower = recipient.toLowerCase();
  const rcpt = rcpts.find(
    (candidate) =>
      isRecord(candidate) &&
      typeof candidate.email === "string" &&
      candidate.email.toLowerCase() === lower
  );
  return isRecord(rcpt) ? rcpt.parameters : undefined;
};

/**
 * Whether an SMTP Submission's outcomes are reported by DSN: never for a null reverse path (RFC 5321
 * §4.5.5, RFC 3461 §5.2), and never for a JMAP one, whose client reads deliveryStatus.
 */
export const reportsDsns = (submission: {
  origin: string;
  envelope: Record<string, unknown>;
}): boolean =>
  submission.origin === "smtp" &&
  (submission.envelope as SmtpEnvelope).nullReversePath !== true;

/** RET and ENVID; RET absent returns the header (RFC 3461 §4.3 leaves it to the server). */
export const dsnEnvelope = (envelope: Record<string, unknown>): DsnEnvelope => {
  const parameters = (envelope as SmtpEnvelope).mailFrom?.parameters;
  return {
    envid: param(parameters, "ENVID"),
    ret: param(parameters, "RET")?.toUpperCase() === "FULL" ? "FULL" : "HDRS",
  };
};

/** NOTIFY's kinds: NEVER none, and absent FAILURE only (docs/smtp-conformance.md R2, Postfix's default). */
const notifyOf = (value: string | null): ReadonlySet<Notify> => {
  const kinds = (value ?? "FAILURE").toUpperCase().split(",");
  return new Set(kinds.filter((kind): kind is Notify => kind !== "NEVER"));
};

/**
 * The action a recipient's status calls for, before NOTIFY and what was reported: a failure; a
 * delivery the remote MX accepted, `relayed` since Email Sending passes no NOTIFY on (RFC 3461
 * §5.2.2(b)); an acceptance by Email Sending, `relayed` only when no event will follow; a retry or a
 * deferral, `delayed`.
 */
const actionOf = (
  status: DsnStatus,
  eventsOn: boolean
): [DsnReport, Notify] | null => {
  if (status.delivered === "no") {
    return ["failed", "FAILURE"];
  }
  if (status.delivered === "yes") {
    return ["relayed", "SUCCESS"];
  }
  if (!status.smtpReply.startsWith("2")) {
    return ["delayed", "DELAY"];
  }
  return eventsOn ? null : ["relayed", "SUCCESS"];
};

/** The reports due for an SMTP Submission's recipients now, in recipient order. */
export const dueDsnReports = (
  submission: {
    origin: string;
    envelope: Record<string, unknown>;
    deliveryStatus: Record<string, unknown>;
  },
  eventsOn: boolean
): DueReport[] => {
  if (!reportsDsns(submission)) {
    return [];
  }
  const due: DueReport[] = [];
  for (const [recipient, entry] of Object.entries(submission.deliveryStatus)) {
    const status = statusOf(entry);
    const action = status && actionOf(status, eventsOn);
    const parameters = rcptParameters(
      submission.envelope as SmtpEnvelope,
      recipient
    );
    const reported = status?.reported ?? [];
    if (
      status &&
      action &&
      notifyOf(param(parameters, "NOTIFY")).has(action[1]) &&
      !reported.includes(action[0]) &&
      // A delay is news only before the recipient's outcome was told.
      !(action[0] === "delayed" && reported.length > 0)
    ) {
      due.push({
        action: action[0],
        orcpt: param(parameters, "ORCPT"),
        recipient,
        status,
      });
    }
  }
  return due;
};

/**
 * Whether a recipient waits on Email Sending's events: accepted, not yet delivered. Only then does
 * `outbound.events` change what is due, so only then need its caller read the settings.
 */
export const awaitsEvents = (
  deliveryStatus: Record<string, unknown>
): boolean =>
  Object.values(deliveryStatus).some((entry) => {
    const status = statusOf(entry);
    return status?.delivered === "queued" && status.smtpReply.startsWith("2");
  });

/**
 * The deliveryStatus an update writes: `next` when given, else the current one. For an SMTP
 * Submission each recipient keeps its `reported`, since the send job and the events write whole
 * entries without it.
 */
export const keepReported = (
  current: { origin: string; deliveryStatus: Record<string, unknown> },
  next: Record<string, unknown> | undefined
): Record<string, unknown> => {
  if (next === undefined || current.origin !== "smtp") {
    return next ?? current.deliveryStatus;
  }
  return Object.fromEntries(
    Object.entries(next).map(([recipient, entry]) => {
      const reported = (
        current.deliveryStatus[recipient] as DsnStatus | undefined
      )?.reported;
      return [
        recipient,
        reported && !(entry as DsnStatus).reported
          ? { ...(entry as DsnStatus), reported }
          : entry,
      ];
    })
  );
};
