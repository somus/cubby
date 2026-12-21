// The smtp suite: SMTP submission against `wrangler dev` through the local mail bridge, or on the
// staging target against the deployed Worker's public mail host (`mail.host`, through the relay of
// ADR 0058), on implicit TLS as a client reaches port 465. No maintained open-source
// submission-server suite exists (searched 2026-10-25), so it runs three kinds of check, each one
// test id:
// - our transcripts (`smtp/transcripts/*.txt`), byte-exact sessions with the replies expected;
// - swaks, the SMTP test tool (src/swaks.ts), and Python's smtplib (`smtp/smtplib-checks.py`), as
//   real clients;
// - flows across the send job and the dev send stub: a retried submission, the envelope sender, and
//   DSNs filed after a bounce or a delivery queued as Email Sending's event subscription would.
//   They need the stub and the bridge's event queue, so they run only locally.
// Mail goes only to the run's own-domain Addresses (locally, Miniflare's send_email stub); the
// outbound sandbox is on, so a recipient anywhere else is refused before any send.
/* oxlint-disable no-await-in-loop -- checks run one after another against one server */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";

import { runEnv } from "../env";
import { jmap, poll, sentMessages } from "../mail";
import type { MailBridge } from "../mail-bridge";
import type { Fixtures, SeededUser } from "../seed";
import type { DevServer } from "../server";
import { filtered, log, SuiteUnavailableError } from "../suite";
import type { RunContext, Suite } from "../suite";
import { SWAKS_VERSION, swaksCommand } from "../swaks";
import type { ActualResult } from "../table";
import { openWire, parseTranscript, runTranscript } from "./wire";
import type { MailEndpoint } from "./wire";

const SUITE_DIR = path.join(import.meta.dirname, "..", "..", "smtp");
const TRANSCRIPTS = path.join(SUITE_DIR, "transcripts");
/** A recipient the outbound sandbox refuses: not one of the run's Domains. */
const OUTSIDE = "nobody@example.com";

/**
 * Each run User's recipient budgets, raised past what one run submits, so the recipient cap and not
 * a budget answers the 51st RCPT (`newAccountBudgetPerDay` is 100 and the burst 20 a minute). They
 * are Account settings, so on staging they end with the run's Users. Staging sets them as it makes
 * the Users (`provisionMode`), since a PATCH reaches an Account already in use only by the
 * Directory's outbox, seconds later.
 */
export const ACCOUNT_BUDGETS = {
  burstPerMinute: 10_000,
  outboundBudgetPerDay: 10_000,
};

/**
 * Raises the run Users' budgets, then turns SMTP on, and whatever else `extra` sets, through the
 * admin API; returns the server's settings. On staging the switches are already on and stay on.
 */
export const enableMail = async (
  server: DevServer,
  fixtures: Fixtures,
  extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>> => {
  const patch = async (pathname: string, body: Record<string, unknown>) => {
    const response = await server.request(pathname, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${fixtures.operator.appPassword}`,
        "content-type": "application/json",
      },
      method: "PATCH",
    });
    if (!response.ok) {
      throw new Error(
        `PATCH ${pathname}: HTTP ${response.status} ${await response.text()}`
      );
    }
    return (await response.json()) as Record<string, unknown>;
  };
  for (const user of [fixtures.primary, fixtures.secondary]) {
    await patch(`/admin/accounts/${user.accountId}`, ACCOUNT_BUDGETS);
  }
  return patch("/admin/settings", { "smtp.enabled": true, ...extra });
};

/** The deployed Worker's public IMAP and SMTP host, from its settings; throws when it has none. */
export const mailHost = (settings: Record<string, unknown>): string => {
  const host = settings["mail.host"];
  if (typeof host !== "string" || host === "") {
    throw new Error("the deployed Worker has no mail.host setting");
  }
  return host;
};

/** The deployed Worker's mail host as an endpoint, trusted through the system roots. */
const deployedHost = (
  settings: Record<string, unknown>
): Omit<MailEndpoint, "port"> => {
  const host = mailHost(settings);
  return { address: host, ca: undefined, host };
};

const base64 = (text: string) => Buffer.from(text).toString("base64");

/** What a check needs: where to connect, the CA file, the server and its Users, and the run's tag. */
interface SmtpRun {
  endpoint: MailEndpoint;
  /** The name the server greets with: `mail.host` once set (ADR 0045), else `canonicalHost`. */
  greetingHost: string;
  caPath: string;
  server: DevServer;
  /** The local mail bridge; absent on staging, where the flows that need it are skipped. */
  bridge: MailBridge | undefined;
  primary: SeededUser;
  secondary: SeededUser;
  domain: string;
  /**
   * Starts every subject this run sends, so its messages are told from other runs'; an ENVID too,
   * so xtext-safe.
   */
  tag: string;
  dir: string;
}

const transcriptVars = (run: SmtpRun): Record<string, string> => {
  const { primary, secondary } = run;
  return {
    domain: run.domain,
    host: run.greetingHost,
    "login:pass": base64(primary.appPassword),
    "login:user": base64(primary.address),
    long: "x".repeat(2100),
    outside: OUTSIDE,
    outsidedomain: OUTSIDE.split("@")[1] as string,
    "plain:authzid": base64(
      `${secondary.address}\0${primary.address}\0${primary.appPassword}`
    ),
    "plain:primary": base64(`\0${primary.address}\0${primary.appPassword}`),
    "plain:wrong": base64(`\0${primary.address}\0not-the-password`),
    primary: primary.address,
    run: run.tag,
    secondary: secondary.address,
  };
};

const outcome = (failures: string[]): ActualResult =>
  failures.length === 0
    ? { required: false, status: "pass" }
    : {
        error: failures.join("; "),
        failures: failures.toSorted(),
        required: false,
        status: "fail",
      };

const runTranscripts = async (
  run: SmtpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  const names = await readdir(TRANSCRIPTS);
  const files = names.filter((name) => name.endsWith(".txt")).toSorted();
  for (const file of files) {
    const steps = parseTranscript(
      await readFile(path.join(TRANSCRIPTS, file), "utf-8"),
      transcriptVars(run)
    );
    const mismatch = await runTranscript(steps, run.endpoint).catch(
      (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    );
    results.set(
      `transcript/${file.replace(/\.txt$/u, "")}`,
      outcome(mismatch === null ? [] : [mismatch])
    );
  }
};

// ------------------------------------------------------------------ flows through the send stub

interface Envelope {
  mailFrom: string;
  mailParameters?: string;
  rcptTo: string;
  rcptParameters?: string;
}

/** A command's parameters after a space, or nothing. */
const params = (value?: string) => (value ? ` ${value}` : "");

/** One authenticated transaction as `user`; returns the reply to the end of DATA. */
const submit = async (
  run: SmtpRun,
  user: SeededUser,
  envelope: Envelope,
  message: string
): Promise<string> => {
  const wire = await openWire(run.endpoint);
  const step = async (command: string, want: number) => {
    wire.write(`${command}\r\n`);
    const answer = await wire.reply();
    if (answer.code !== want) {
      throw new Error(`${command.split(" ")[0]}: ${answer.lines.join(" / ")}`);
    }
    return answer.lines.at(-1) as string;
  };
  try {
    await wire.reply();
    await step("EHLO client.example", 250);
    await step(
      `AUTH PLAIN ${base64(`\0${user.address}\0${user.appPassword}`)}`,
      235
    );
    await step(
      `MAIL FROM:<${envelope.mailFrom}>${params(envelope.mailParameters)}`,
      250
    );
    await step(
      `RCPT TO:<${envelope.rcptTo}>${params(envelope.rcptParameters)}`,
      250
    );
    await step("DATA", 354);
    wire.write(`${message.replaceAll("\n", "\r\n")}\r\n.\r\n`);
    const end = await wire.reply();
    wire.write("QUIT\r\n");
    return end.lines.join(" / ");
  } finally {
    wire.close();
  }
};

const textMessage = (run: SmtpRun, subject: string, extra = ""): string =>
  [
    `From: Primary <${run.primary.address}>`,
    `To: <${run.secondary.address}>`,
    `Subject: ${run.tag} ${subject}`,
    ...(extra ? [extra] : []),
    "",
    `A message for the smtp suite's "${subject}" check.`,
  ].join("\n");

/** The copies of a run's message the send stub received, by subject. */
const stubCopies = async (run: SmtpRun, subject: string): Promise<string[]> => {
  const sent = await sentMessages(run.server);
  return sent.filter((raw) =>
    raw.includes(`Subject: ${run.tag} ${subject}\r\n`)
  );
};

/** The provider Message-ID the stub gave the message, once it was sent. */
const providerId = async (run: SmtpRun, subject: string): Promise<string> => {
  const raw = await poll(
    async () => {
      const [first] = await stubCopies(run, subject);
      return first;
    },
    `the send stub never received "${subject}"`,
    30_000
  );
  const id = /^Message-ID: (?<id>\S+)\r$/imu.exec(raw)?.groups?.id;
  if (!id) {
    throw new Error(`the stub's copy of "${subject}" has no Message-ID`);
  }
  return id;
};

/** Queues one Email Sending event for the run's message to the secondary User. */
const sendEvent = async (
  run: SmtpRun,
  subject: string,
  kind: "bounced" | "delivered",
  detail: Record<string, unknown>
): Promise<void> => {
  await (run.bridge as MailBridge).sendEvent({
    metadata: { eventTimestamp: new Date().toISOString() },
    payload: {
      ...detail,
      messageId: await providerId(run, subject),
      recipient: run.secondary.address,
    },
    type: `cf.email.sending.message.${kind}`,
  });
};

/** The raw DSNs (mail from mailer-daemon) in the primary User's Account. */
const dsns = async (run: SmtpRun): Promise<string[]> => {
  const { primary, server } = run;
  const responses = await jmap(server, primary, [
    [
      "Email/query",
      { accountId: primary.accountId, filter: { from: "mailer-daemon" } },
      "q",
    ],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: primary.accountId,
        properties: ["blobId"],
      },
      "g",
    ],
  ]);
  const list = (responses[1]?.[1].list ?? []) as { blobId: string }[];
  return Promise.all(
    list.map(async ({ blobId }) => {
      const response = await server.request(
        `/jmap/download/${primary.accountId}/${blobId}/dsn.eml?type=message/rfc822`,
        { headers: { authorization: `Bearer ${primary.appPassword}` } }
      );
      return response.text();
    })
  );
};

/** The DSN reporting on the message with `subject`, once filed. */
const dsnFor = (run: SmtpRun, subject: string): Promise<string> =>
  poll(
    async () => {
      const filed = await dsns(run);
      return filed.find((raw) =>
        raw.includes(`Subject: ${run.tag} ${subject}\r\n`)
      );
    },
    `no DSN for "${subject}" reached the primary User's Inbox`,
    60_000
  );

/** Each `pattern` (a line of the DSN, as a regular expression) the DSN lacks. */
const missing = (raw: string, patterns: string[]): string[] =>
  patterns
    .filter((pattern) => !new RegExp(`^${pattern}\r?$`, "imu").test(raw))
    .map((pattern) => `the DSN has no line matching ${pattern}`);

/**
 * A client's retry of the same message (same envelope, same bytes, its own Message-ID) inside 15
 * minutes is answered with the first Submission and sent once (docs/smtp-conformance.md E4).
 */
const duplicateRetry = async (run: SmtpRun): Promise<string[]> => {
  const subject = "duplicate retry";
  const message = textMessage(
    run,
    subject,
    `Message-ID: <retry-${run.tag}@${run.domain}>`
  );
  const envelope = {
    mailFrom: run.primary.address,
    rcptTo: run.secondary.address,
  };
  const first = await submit(run, run.primary, envelope, message);
  const second = await submit(run, run.primary, envelope, message);
  await providerId(run, subject);
  // The send job runs as soon as the Submission commits; a second send would follow within it.
  await Bun.sleep(3000);
  const { length: copies } = await stubCopies(run, subject);
  return [
    ...(first === second
      ? []
      : [`the retry was answered "${second}", the first "${first}"`]),
    ...(copies === 1 ? [] : [`the send stub received ${copies} copies`]),
  ];
};

/**
 * MAIL FROM a `+tag` of the User's Address, as msmtp sends its login, with From the Address: the
 * envelope sender given to Email Sending is From's Identity (ADR 0036). The stub refuses a send
 * whose envelope sender is not the From address, so its copy shows which one went.
 */
const envelopeFromIdentity = async (run: SmtpRun): Promise<string[]> => {
  const subject = "envelope from the Identity";
  const [local, domain] = run.primary.address.split("@");
  const end = await submit(
    run,
    run.primary,
    { mailFrom: `${local}+cli@${domain}`, rcptTo: run.secondary.address },
    textMessage(run, subject)
  );
  if (!end.startsWith("250 ")) {
    return [`the end of DATA was answered "${end}"`];
  }
  await providerId(run, subject);
  return [];
};

/**
 * A bounce after Email Sending accepted the message (a `bounced` event) files a failure DSN in the
 * sender's Inbox, with the default NOTIFY (FAILURE), ENVID and ORCPT echoed, the provider's reason
 * as an `smtp` Diagnostic-Code and the header returned (no RET) (ADR 0037; RFC 3461, RFC 3464).
 */
const dsnAfterBounce = async (run: SmtpRun): Promise<string[]> => {
  const subject = "bounced";
  const { secondary } = run;
  const end = await submit(
    run,
    run.primary,
    {
      mailFrom: run.primary.address,
      mailParameters: `ENVID=bounce-${run.tag}`,
      rcptParameters: `ORCPT=rfc822;${secondary.address}`,
      rcptTo: secondary.address,
    },
    textMessage(run, subject)
  );
  if (!end.startsWith("250 ")) {
    return [`the end of DATA was answered "${end}"`];
  }
  const reason = "550 5.1.1 The email account does not exist";
  await sendEvent(run, subject, "bounced", { bounce: { reason } });
  const raw = await dsnFor(run, subject);
  return missing(raw, [
    'From: "Mail Delivery System" <mailer-daemon@[^>]+>',
    "Auto-Submitted: auto-replied",
    "Content-Type: multipart/report; report-type=delivery-status;.*",
    `Original-Envelope-Id: bounce-${run.tag}`,
    `Original-Recipient: rfc822; ?${secondary.address}`,
    `Final-Recipient: rfc822; ${secondary.address}`,
    "Action: failed",
    String.raw`Status: 5\.1\.1`,
    `Diagnostic-Code: smtp; ${reason}`,
    "Content-Type: text/rfc822-headers",
  ]);
};

/**
 * NOTIFY=SUCCESS is told at the `delivered` event as `relayed` (ADR 0037, RFC 3461 §5.2.2(b)), and
 * RET=FULL returns the whole message.
 */
const dsnAfterDelivery = async (run: SmtpRun): Promise<string[]> => {
  const subject = "delivered";
  const end = await submit(
    run,
    run.primary,
    {
      mailFrom: run.primary.address,
      mailParameters: "RET=FULL",
      rcptParameters: "NOTIFY=SUCCESS",
      rcptTo: run.secondary.address,
    },
    textMessage(run, subject)
  );
  if (!end.startsWith("250 ")) {
    return [`the end of DATA was answered "${end}"`];
  }
  await sendEvent(run, subject, "delivered", {
    delivery: { smtpResponse: "250 2.0.0 Ok: queued" },
  });
  const raw = await dsnFor(run, subject);
  return missing(raw, [
    `Final-Recipient: rfc822; ${run.secondary.address}`,
    "Action: relayed",
    String.raw`Status: 2\.\d+\.\d+`,
    "Content-Type: message/rfc822",
  ]);
};

/**
 * No DSN for a null reverse path (RFC 5321 §4.5.5, RFC 3461 §5.2) or NOTIFY=NEVER, whatever the
 * outcome: both bounce, then a third message bounces, and once its DSN is filed neither of the first
 * two has one.
 */
const dsnWithheld = async (run: SmtpRun): Promise<string[]> => {
  const to = run.secondary.address;
  const sends: [string, Envelope][] = [
    ["withheld null path", { mailFrom: "", rcptTo: to }],
    [
      "withheld NOTIFY=NEVER",
      {
        mailFrom: run.primary.address,
        rcptParameters: "NOTIFY=NEVER",
        rcptTo: to,
      },
    ],
    ["withheld barrier", { mailFrom: run.primary.address, rcptTo: to }],
  ];
  for (const [subject, envelope] of sends) {
    const end = await submit(
      run,
      run.primary,
      envelope,
      textMessage(run, subject)
    );
    if (!end.startsWith("250 ")) {
      return [`"${subject}" was answered "${end}"`];
    }
    await sendEvent(run, subject, "bounced", {
      bounce: { reason: "550 5.1.1 No such user" },
    });
  }
  await dsnFor(run, "withheld barrier");
  const filed = await dsns(run);
  return sends
    .slice(0, 2)
    .map(([subject]) => subject)
    .filter((subject) =>
      filed.some((raw) => raw.includes(`Subject: ${run.tag} ${subject}\r\n`))
    )
    .map((subject) => `a DSN was filed for "${subject}"`);
};

const FLOWS: Record<string, (run: SmtpRun) => Promise<string[]>> = {
  "flow/dsn-after-bounce": dsnAfterBounce,
  "flow/dsn-after-delivery": dsnAfterDelivery,
  "flow/dsn-withheld": dsnWithheld,
  "flow/duplicate-retry": duplicateRetry,
  "flow/envelope-from-identity": envelopeFromIdentity,
};

const runFlows = async (
  run: SmtpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  for (const [id, flow] of Object.entries(FLOWS)) {
    // Each flow reads the dev send stub, and the DSN flows queue events through the bridge.
    if (run.bridge === undefined) {
      results.set(id, { required: false, status: "skip" });
      continue;
    }
    const failures = await flow(run).catch((error: unknown) => [
      error instanceof Error ? error.message : String(error),
    ]);
    results.set(id, outcome(failures));
  }
};

// ------------------------------------------------------------------ swaks and smtplib

interface SwaksCase {
  args: string[];
  /** swaks's exit code when the server behaves (its EXIT CODES: 24 no RCPT accepted, 28 AUTH failed). */
  exit: number;
}

const swaksCases = (run: SmtpRun): Record<string, SwaksCase> => ({
  "swaks/auth-login": { args: ["--auth", "LOGIN"], exit: 0 },
  "swaks/auth-plain": { args: ["--auth", "PLAIN"], exit: 0 },
  "swaks/bad-password": {
    args: ["--auth", "PLAIN", "--auth-password", "not-the-password"],
    exit: 28,
  },
  "swaks/null-path": {
    args: [
      "--auth",
      "PLAIN",
      "--from",
      "<>",
      "--header",
      `From: ${run.primary.address}`,
    ],
    exit: 0,
  },
  "swaks/pipeline": { args: ["--auth", "PLAIN", "--pipeline"], exit: 0 },
  "swaks/quit-after-rcpt": {
    args: ["--auth", "PLAIN", "--quit-after", "RCPT"],
    exit: 0,
  },
  "swaks/sandbox-refused": {
    args: ["--auth", "PLAIN", "--to", OUTSIDE],
    exit: 24,
  },
});

const runSwaks = async (
  run: SmtpRun,
  swaks: string[],
  results: Map<string, ActualResult>
): Promise<void> => {
  const transcript: string[] = [];
  for (const [id, { args, exit }] of Object.entries(swaksCases(run))) {
    const child = Bun.spawn(
      [
        ...swaks,
        "--server",
        run.endpoint.host,
        "--port",
        String(run.endpoint.port),
        "--tls-on-connect",
        // The relay picks its certificate by the name the client sends (SNI) and refuses none;
        // swaks sends one only when asked. A local harness dials an address and needs none.
        ...(isIP(run.endpoint.host) ? [] : ["--tls-sni", run.endpoint.host]),
        "--tls-verify",
        "--tls-ca-path",
        run.caPath,
        "--ehlo",
        "client.example",
        "--from",
        run.primary.address,
        "--to",
        run.secondary.address,
        "--auth-user",
        run.primary.address,
        "--auth-password",
        run.primary.appPassword,
        "--header",
        `Subject: ${run.tag} ${id}`,
        "--body",
        `Sent by swaks for the smtp suite's ${id} check.`,
        ...args,
      ],
      { env: runEnv(), stderr: "pipe", stdin: "ignore", stdout: "pipe" }
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    transcript.push(`== ${id}: exit ${code}`, stdout, stderr);
    results.set(
      id,
      outcome(code === exit ? [] : [`swaks exited ${code}, not ${exit}`])
    );
  }
  await writeFile(path.join(run.dir, "swaks.log"), transcript.join("\n"));
};

const runSmtplib = async (
  run: SmtpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  const child = Bun.spawn(
    ["python3", "-I", path.join(SUITE_DIR, "smtplib-checks.py")],
    { env: runEnv(), stderr: "pipe", stdin: "pipe", stdout: "pipe" }
  );
  child.stdin.write(
    JSON.stringify({
      ca: run.caPath,
      host: run.endpoint.host,
      outside: OUTSIDE,
      port: run.endpoint.port,
      primary: {
        address: run.primary.address,
        password: run.primary.appPassword,
      },
      run: run.tag,
      secondary: { address: run.secondary.address },
    })
  );
  await child.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await writeFile(path.join(run.dir, "smtplib.log"), `${stdout}\n${stderr}`);
  if (code !== 0) {
    throw new Error(`smtplib-checks.py exited ${code}: ${stderr.trim()}`);
  }
  for (const line of stdout.trim().split("\n")) {
    const { id, error } = JSON.parse(line) as {
      id: string;
      error: string | null;
    };
    results.set(id, outcome(error === null ? [] : [error]));
  }
};

let swaks: string[] = [];

export const smtp: Suite = {
  // The outbound sandbox on, as on staging: a recipient outside the run's Domain is refused.
  devVars: () => ({ OUTBOUND_RECIPIENT_SCOPE: "own-domains" }),
  modes: ["basic"],
  name: "smtp",
  needsBridge: true,
  needsEdge: false,
  needsRelay: false,
  prepare: async () => {
    if (!Bun.which("python3")) {
      throw new SuiteUnavailableError("smtp needs python3 on PATH for smtplib");
    }
    swaks = await swaksCommand();
    log(`smtp: swaks ${SWAKS_VERSION} as ${swaks.join(" ")}`);
    return SUITE_DIR;
  },
  run: async (context: RunContext) => {
    const { bridge, dir, fixtures, filter, server, tls } = context;
    const settings = await enableMail(server, fixtures);
    const listener = bridge?.listen("submission", 0);
    const run: SmtpRun = {
      bridge,
      caPath: tls.caPath,
      dir,
      domain: fixtures.domain,
      endpoint:
        listener === undefined
          ? { ...deployedHost(settings), port: 465 }
          : {
              address: "127.0.0.1",
              ca: tls.ca,
              host: "localhost",
              port: listener.port,
            },
      greetingHost:
        typeof settings["mail.host"] === "string" &&
        settings["mail.host"] !== ""
          ? settings["mail.host"]
          : server.canonicalHost,
      primary: fixtures.primary,
      secondary: fixtures.secondary,
      server,
      tag: `smtp-${Date.now().toString(36)}`,
    };
    const results = new Map<string, ActualResult>();
    try {
      await runTranscripts(run, results);
      await runFlows(run, results);
      await runSwaks(run, swaks, results);
      await runSmtplib(run, results);
    } finally {
      listener?.stop();
    }
    return filtered(results, filter);
  },
  tablePath: path.join(
    import.meta.dirname,
    "..",
    "..",
    "expected",
    "smtp.json"
  ),
};
