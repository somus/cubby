// An SMTP session for the perf suite: driven in memory against one Account's object, its `smtp()`
// calls counted, its credential always valid and every address that Account's, so a flow counts
// the Account's work, the R2 put and the RPCs.
import type { AccountRpc } from "../../src/contracts";
import { SMTP_DATA_BYTES } from "../../src/mail-session/memory";
import { SMTP_TIMES, SmtpSession } from "../../src/smtp/session";
import { countedWritable } from "../support/imap-client";
import type { OutputCount } from "../support/imap-client";
import { plain, SmtpClient } from "../support/smtp-client";
import { perfCaller } from "./imap-session-fixture";

/** A session on `accountId` after EHLO and AUTH, with `calls` counting its `smtp()` calls. */
export const openSmtpSession = async (options: {
  accountId: string;
  rpc: AccountRpc;
  bucket: R2Bucket;
  marker: string;
  calls: { count: number };
  /** Counts the session's writes to the client. */
  output?: OutputCount;
}): Promise<{ client: SmtpClient; done: Promise<void> }> => {
  const { accountId, calls, rpc } = options;
  const caller = perfCaller(accountId);
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const session = new SmtpSession(
    {
      close: () => Promise.resolve(),
      readable: toServer.readable,
      remoteAddress: null,
      secure: true,
      source: "binding",
      writable: options.output
        ? countedWritable(toClient.writable, options.output)
        : toClient.writable,
    },
    {
      account: () => ({
        smtp: (ctx, op) => {
          calls.count += 1;
          return rpc.smtp(ctx, op);
        },
      }),
      bucket: options.bucket,
      enabled: () => Promise.resolve(true),
      host: "mail.example.org",
      limitedDelayMs: 0,
      limits: { auth: { limit: () => Promise.resolve({ success: true }) } },
      log: () => null,
      marker: options.marker,
      memoryBudget: SMTP_DATA_BYTES,
      metric: () => null,
      resolve: () => Promise.resolve(accountId),
      sandbox: () => Promise.resolve(null),
      sessionId: "perf",
      times: SMTP_TIMES,
      verify: () => Promise.resolve(caller),
    }
  );
  const done = session.run();
  const client = new SmtpClient(toClient.readable, toServer.writable);
  await client.reply();
  await client.send("EHLO perf.example");
  await client.send(`AUTH PLAIN ${plain("me@example.org", "secret")}`);
  return { client, done };
};
