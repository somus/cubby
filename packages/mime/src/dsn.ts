// Delivery Status Notifications (RFC 3464): the report an SMTP Submission's outcomes are told by.
// Built on the multipart/report builder (`report.ts`), with report-type delivery-status.

import type { MailAddress } from "@cubby/model";

import { formatDate } from "./assemble";
import { mailbox } from "./mdn";
import { buildReport, reportText } from "./report";
import type { ReportField } from "./report";
import { encodeWords } from "./rfc2047";

/** RFC 3464 §2.3.3's actions; `expanded` is a list's, which no Submission reaches. */
export type DsnAction = "failed" | "delayed" | "delivered" | "relayed";

/** One recipient's per-recipient fields (RFC 3464 §2.3). */
export interface DsnRecipient {
  /** The address the outcome is for, written as `rfc822;<address>`. */
  finalRecipient: string;
  /** ORCPT's `addr-type;address`, the address xtext-decoded (RFC 3461 §4.2), or null. */
  originalRecipient: string | null;
  action: DsnAction;
  /** RFC 3463's status code, its class matching the action. */
  status: string;
  /**
   * The reply, with its diagnostic type (RFC 3464 §2.3.6): `smtp` for a remote server's or the
   * provider's text, an `X-` type for one the reporting system wrote itself; or null.
   */
  diagnosticCode: { type: string; text: string } | null;
  /** The remote MTA's DNS name, or null when not known. */
  remoteMta: string | null;
}

export interface DsnSpec {
  boundary: string;
  /** The reporting system, `Mail Delivery System <mailer-daemon@...>`. */
  from: MailAddress;
  /** The envelope sender the report goes to. */
  to: string;
  subject: string;
  date: Date;
  /** Without angle brackets. */
  messageId: string;
  /** The reporting host's DNS name (Reporting-MTA). */
  reportingMta: string;
  /** ENVID, xtext-decoded (RFC 3461 §4.4), or null. */
  envelopeId: string | null;
  /** When the message was submitted (Arrival-Date). */
  arrivalDate: Date;
  recipients: readonly DsnRecipient[];
  textBody: string;
  /** RET=FULL's whole message, or the header RET=HDRS and the default return; null for neither. */
  returned: { kind: "message" | "headers"; bytes: Uint8Array } | null;
}

/**
 * Builds a DSN (RFC 3464 §2): the per-message fields, then one group per recipient, and the
 * returned message or its header as the third component. Auto-Submitted marks it automatic
 * (RFC 3834 §5), so no responder answers it.
 */
export const buildDsn = (spec: DsnSpec): Uint8Array => {
  // RFC 3464 §2.2's order.
  const perMessage: ReportField[] = [
    ...(spec.envelopeId === null
      ? []
      : [["Original-Envelope-Id", spec.envelopeId] as const]),
    ["Reporting-MTA", `dns; ${spec.reportingMta}`],
    ["Arrival-Date", formatDate(spec.arrivalDate)],
  ];
  const perRecipient = spec.recipients.map((r): ReportField[] => [
    ...(r.originalRecipient === null
      ? []
      : [["Original-Recipient", r.originalRecipient] as const]),
    ["Final-Recipient", `rfc822; ${r.finalRecipient}`],
    ["Action", r.action],
    ["Status", r.status],
    ...(r.remoteMta === null
      ? []
      : [["Remote-MTA", `dns; ${r.remoteMta}`] as const]),
    ...(r.diagnosticCode === null
      ? []
      : [
          [
            "Diagnostic-Code",
            `${r.diagnosticCode.type}; ${r.diagnosticCode.text}`,
          ] as const,
        ]),
  ]);
  return buildReport({
    boundary: spec.boundary,
    groups: [perMessage, ...perRecipient],
    header: [
      `From: ${mailbox(spec.from)}`,
      `To: <${reportText(spec.to)}>`,
      `Subject: ${encodeWords(spec.subject)}`,
      `Date: ${formatDate(spec.date)}`,
      `Message-ID: <${reportText(spec.messageId)}>`,
      "Auto-Submitted: auto-replied",
    ],
    reportType: "delivery-status",
    returnedHeader:
      spec.returned?.kind === "headers" ? spec.returned.bytes : null,
    returnedMessage:
      spec.returned?.kind === "message" ? spec.returned.bytes : null,
    text: spec.textBody,
  });
};
