// `account canary-headers`: the header-allowlist canary. Email Sending documents a header allowlist
// for raw sends that it did not enforce when measured (ADR 0009); SMTP clients add headers that are
// neither listed nor `X-`. This sends one message carrying them, through the Account's ordinary send
// path, to an address on one of the deployment's own Domains, and reports whether the provider
// refused it (`E_HEADER_NOT_ALLOWED`). A refusal also counts in the `sendAttempts` metric, which
// doctor's `headerNotAllowed` condition reads for 24 hours.
import { Result } from "@cubby/result";
import { z } from "zod";

import { invalid } from "./client";
import type { CliProblem, Profile } from "./client";
import {
  CORE,
  httpProblem,
  jmapClient,
  MAIL,
  methodError,
  SUBMISSION,
} from "./jmap-client";
import type { JmapRuntime } from "./jmap-client";

/** Headers SMTP clients commonly add that the documented allowlist neither lists nor exempts. */
const canaryHeaders = (from: string): string[] => [
  "User-Agent: cubby header canary",
  `Disposition-Notification-To: <${from}>`,
  `Autocrypt: addr=${from}; keydata=AAAA`,
  "Openpgp: preference=signencrypt",
  "Content-Language: en",
  "TLS-Required: No",
];

export interface CanaryReport {
  accountId: string;
  from: string;
  to: string;
  submissionId: string;
  /** The recipient's outcome: taken by the provider, refused, or still retrying when polling ended. */
  outcome: "accepted" | "refused" | "pending";
  smtpReply: string | null;
  headerNotAllowed: boolean;
}

export interface CanaryRuntime extends JmapRuntime {
  /** Between polls of the Submission; the send job runs from the Account's next alarm. */
  pollMs?: number;
  polls?: number;
  now?: () => number;
}

const domainOf = (address: string): string =>
  address.slice(address.lastIndexOf("@") + 1).toLowerCase();

const canaryMessage = (from: string, to: string, at: Date): Uint8Array =>
  new TextEncoder().encode(
    [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: cubby header canary ${at.toISOString()}`,
      `Message-ID: <canary-${crypto.randomUUID()}@${domainOf(from)}>`,
      ...canaryHeaders(from),
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "A probe of which headers Email Sending accepts on raw sends. It needs no answer.",
      "",
    ].join("\r\n")
  );

const deliverySchema = z.object({
  delivered: z.string(),
  smtpReply: z.string().nullable().optional(),
});
const statusesSchema = z.array(
  z.object({ deliveryStatus: z.record(z.string(), deliverySchema).nullable() })
);
type Delivery = z.infer<typeof deliverySchema>;
type Client = ReturnType<typeof jmapClient>;
const USING = [CORE, MAIL, SUBMISSION];

/** The id of the Identity `from` and of the Drafts Mailbox the canary is imported into. */
const senderOf = async (
  client: Client,
  accountId: string,
  from: string
): Promise<Result<{ identityId: string; draftsId: string }, CliProblem>> => {
  const identities = await client.api(
    [["Identity/get", { accountId, ids: null }, "i"]],
    undefined,
    USING
  );
  if (identities.isErr()) {
    return identities;
  }
  const listed = z
    .array(z.object({ email: z.string(), id: z.string() }))
    .safeParse(identities.value[0]?.[1].list);
  const identity = listed.success
    ? listed.data.find(
        (item) => item.email.toLowerCase() === from.toLowerCase()
      )
    : undefined;
  if (!identity) {
    return Result.err(invalid(`${from} is not an Identity of ${accountId}`));
  }
  const mailboxes = await client.mailboxes(accountId);
  if (mailboxes.isErr()) {
    return mailboxes;
  }
  const drafts = mailboxes.value.find((mailbox) => mailbox.role === "drafts");
  return drafts
    ? Result.ok({ draftsId: drafts.id, identityId: identity.id })
    : Result.err(invalid(`${accountId} has no Drafts Mailbox`));
};

/** Uploads the canary, imports it as a draft and submits it; the Submission id. */
const sendCanary = async (
  client: Client,
  accountId: string,
  message: { from: string; to: string; raw: Uint8Array },
  sender: { identityId: string; draftsId: string }
): Promise<Result<string, CliProblem>> => {
  const uploaded = await client.send(
    `/jmap/upload/${encodeURIComponent(accountId)}`,
    {
      accept: "application/json",
      body: message.raw,
      method: "POST",
      type: "message/rfc822",
    }
  );
  if (uploaded.isErr()) {
    return uploaded;
  }
  const blob = z.object({ blobId: z.string() }).safeParse(uploaded.value.body);
  if (!(uploaded.value.response.ok && blob.success)) {
    return Result.err(
      httpProblem(uploaded.value.response.status, uploaded.value.body)
    );
  }
  const sent = await client.api(
    [
      [
        "Email/import",
        {
          accountId,
          emails: {
            c: {
              blobId: blob.data.blobId,
              keywords: { $draft: true },
              mailboxIds: { [sender.draftsId]: true },
            },
          },
        },
        "e",
      ],
      [
        "EmailSubmission/set",
        {
          accountId,
          create: {
            s: {
              emailId: "#c",
              envelope: {
                mailFrom: { email: message.from, parameters: null },
                rcptTo: [{ email: message.to, parameters: null }],
              },
              identityId: sender.identityId,
            },
          },
          onSuccessDestroyEmail: ["#s"],
        },
        "s",
      ],
    ],
    undefined,
    USING
  );
  if (sent.isErr()) {
    return sent;
  }
  const submission = sent.value.find(
    ([name]) => name === "EmailSubmission/set"
  );
  const created = z
    .object({ s: z.object({ id: z.string() }) })
    .safeParse(submission?.[1].created);
  if (created.success) {
    return Result.ok(created.data.s.id);
  }
  // Without a submission answer, the first refused call says why: the import ("e") or the submission ("s").
  const refused = submission ?? sent.value.find(([name]) => name === "error");
  return Result.err(
    methodError(
      refused,
      refused?.[2] === "e" ? "Email/import" : "EmailSubmission/set"
    )
  );
};

/** The recipient's status in an EmailSubmission/get list, once the provider answered it. */
const answeredStatus = (list: unknown, to: string): Delivery | null => {
  const listed = statusesSchema.safeParse(list);
  const status = listed.success
    ? listed.data[0]?.deliveryStatus?.[to.toLowerCase()]
    : undefined;
  if (!status) {
    return null;
  }
  return status.delivered === "queued" &&
    status.smtpReply?.startsWith("2") !== true
    ? null
    : status;
};

/** The recipient's status once the provider answered, else null when `polls` ran out. */
const pollDelivery = async (
  client: Client,
  accountId: string,
  submissionId: string,
  to: string,
  runtime: CanaryRuntime,
  polls: number
): Promise<Result<Delivery | null, CliProblem>> => {
  if (polls === 0) {
    return Result.ok(null);
  }
  await client.sleep(runtime.pollMs ?? 5000);
  const got = await client.api(
    [
      [
        "EmailSubmission/get",
        { accountId, ids: [submissionId], properties: ["deliveryStatus"] },
        "g",
      ],
    ],
    undefined,
    USING
  );
  if (got.isErr()) {
    return got;
  }
  const status = answeredStatus(got.value[0]?.[1].list, to);
  return status
    ? Result.ok(status)
    : pollDelivery(client, accountId, submissionId, to, runtime, polls - 1);
};

const canaryOutcome = (status: Delivery | null): CanaryReport["outcome"] => {
  if (status === null) {
    return "pending";
  }
  return status.delivered === "no" ? "refused" : "accepted";
};

/**
 * Sends the canary from `from`, an Identity of `accountId`, to `to`; both must be on `ownDomains`,
 * so the probe never mails anyone outside the deployment. Polls the Submission's deliveryStatus
 * until the provider answers or `polls` run out.
 */
export const headerCanary = async (
  profile: Profile,
  accountId: string,
  addresses: { from: string; to: string; ownDomains: readonly string[] },
  runtime: CanaryRuntime = {}
): Promise<Result<CanaryReport, CliProblem>> => {
  const { from, to } = addresses;
  const own = new Set(addresses.ownDomains.map((name) => name.toLowerCase()));
  if (!(own.has(domainOf(from)) && own.has(domainOf(to)))) {
    return Result.err(
      invalid("--from and --to must both be on one of the deployment's Domains")
    );
  }
  const client = jmapClient(profile, runtime);
  const session = await client.session(accountId);
  if (session.isErr()) {
    return session;
  }
  const sender = await senderOf(client, accountId, from);
  if (sender.isErr()) {
    return sender;
  }
  const raw = canaryMessage(from, to, new Date(runtime.now?.() ?? Date.now()));
  const submissionId = await sendCanary(
    client,
    accountId,
    { from, raw, to },
    sender.value
  );
  if (submissionId.isErr()) {
    return submissionId;
  }
  const status = await pollDelivery(
    client,
    accountId,
    submissionId.value,
    to,
    runtime,
    runtime.polls ?? 24
  );
  if (status.isErr()) {
    return status;
  }
  const smtpReply = status.value?.smtpReply ?? null;
  const report: CanaryReport = {
    accountId,
    from,
    headerNotAllowed: smtpReply?.includes("E_HEADER_NOT_ALLOWED") === true,
    outcome: canaryOutcome(status.value),
    smtpReply,
    submissionId: submissionId.value,
    to,
  };
  if (report.headerNotAllowed) {
    return Result.err({
      code: "headerNotAllowed",
      details: report,
      message:
        "Email Sending refused the canary's headers (E_HEADER_NOT_ALLOWED): decide what assembly does with them",
      status: 502,
    });
  }
  // Unanswered is no pass: automation must not read it as the headers going through.
  return report.outcome === "pending"
    ? Result.err({
        code: "canaryPending",
        details: report,
        message:
          "The provider had not answered the canary when polling ended; run it again or read its Submission",
        status: 504,
      })
    : Result.ok(report);
};
