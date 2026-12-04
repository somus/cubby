// The parsed ESMTP DSN parameters (`@cubby/smtp`) as `SmtpParameters`, the strings the Submission's
// envelope keeps and the store's DSN rules read (`dueDsnReports`, `dsnEnvelope`): NOTIFY as
// "NEVER" or its kinds joined by commas, ORCPT as `<addr-type>;<decoded address>`, ENVID decoded,
// RET as written. Parameters Email Sending has no use for (SIZE, BODY, AUTH) are not kept.
import type { MailParameters, RcptParameters } from "@cubby/smtp";

import type { SmtpParameters } from "./ops";

const kept = (entries: [string, string | null][]): SmtpParameters => {
  const set = entries.filter(([, value]) => value !== null);
  return set.length > 0 ? Object.fromEntries(set) : null;
};

/** MAIL's RET and ENVID. */
export const mailSmtpParameters = (
  parameters: MailParameters
): SmtpParameters =>
  kept([
    ["RET", parameters.ret],
    ["ENVID", parameters.envid],
  ]);

/** RCPT's NOTIFY and ORCPT. */
export const rcptSmtpParameters = ({
  notify,
  orcpt,
}: RcptParameters): SmtpParameters =>
  kept([
    [
      "NOTIFY",
      notify === null || notify === "NEVER" ? notify : notify.join(","),
    ],
    ["ORCPT", orcpt === null ? null : `${orcpt.type};${orcpt.address}`],
  ]);
