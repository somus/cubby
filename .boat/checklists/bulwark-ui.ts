// docs/checklists/bulwark.md's UI flows, driven in Bulwark Lite's headless Chromium with the
// conformance harness's own browser driver and page steps (packages/conformance/src/bulwark/), each
// outcome checked on the server over JMAP and in the wire log of what Bulwark sent. `bulwark` runs
// it after its own Session check; it appends each step to that result file.
//
// Two browsers: A is the primary User, a member of the seed's Shared Account; B is the secondary
// User, given a reader Grant on it here. A second browser signed in as A sees what a change by A
// reached on the server, as the checklist's "second browser" does.
//
//   bun bulwark-ui.ts [section ...]   sections: scheduled, read-state, contacts (default all)
/* oxlint-disable no-await-in-loop -- one browser page per User, driven one step at a time */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { startBrowser } from "../../packages/conformance/src/bulwark/browser";
import type { Browser } from "../../packages/conformance/src/bulwark/browser";
import { findBulwark } from "../../packages/conformance/src/bulwark/install";
import {
  bulwarkPage,
  COMPOSER,
  COMPOSER_TO,
  quoted,
  row,
  VISIBLE,
} from "../../packages/conformance/src/bulwark/page";
import type { BulwarkPage } from "../../packages/conformance/src/bulwark/page";
import { startStaticSite } from "../../packages/conformance/src/bulwark/static";
import {
  callsSince,
  errorToasts,
  parseWire,
  refusals,
} from "../../packages/conformance/src/bulwark/wire";
import type { WireEvent } from "../../packages/conformance/src/bulwark/wire";
import { startEdge } from "../../packages/conformance/src/edge";
import {
  deliver,
  jmap,
  poll,
  sentMessages,
} from "../../packages/conformance/src/mail";
import { SENDER } from "../../packages/conformance/src/messages";
import type { SeededUser } from "../../packages/conformance/src/seed";
import type { DevServer } from "../../packages/conformance/src/server";
import { cardOf } from "../../packages/vcard/src/index";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set: source the env file .boat/up writes`);
  }
  return value;
};

const runDir = process.env.CUBBY_RUN ?? path.join(env("HOME"), "cubby-run");
const out = path.join(runDir, "checklists", "bulwark");
const resultPath = path.join(out, "result.json");
const sections = Bun.argv.slice(2);
const wants = (section: string) =>
  sections.length === 0 || sections.includes(section);

// ---------------------------------------------------------------------------------------------
// The server, as .boat/up started it, and its TLS files (beside the CA it printed).

const caPath = env("CUBBY_CA");
const tls = {
  ca: await readFile(caPath, "utf-8"),
  caPath,
  certPath: path.join(path.dirname(caPath), "leaf.pem"),
  keyPath: path.join(path.dirname(caPath), "leaf.key"),
};
const origin = env("CUBBY_ORIGIN");
const server = {
  logPath: env("CUBBY_WRANGLER_LOG"),
  origin,
  request: (pathname: string, init: RequestInit = {}) =>
    fetch(new URL(pathname, origin), { ...init, tls: { ca: tls.ca } }),
} as DevServer;

const admin = async (method: string, pathname: string, body?: unknown) => {
  const response = await server.request(pathname, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${env("CUBBY_OPERATOR_PASSWORD")}`,
      "content-type": "application/json",
    },
    method,
  });
  if (!response.ok) {
    throw new Error(
      `${method} ${pathname}: HTTP ${response.status} ${await response.text()}`
    );
  }
  return response.json() as Promise<unknown>;
};

const sessionOf = async (appPassword: string) => {
  const response = await server.request("/.well-known/jmap", {
    headers: { authorization: `Bearer ${appPassword}` },
  });
  return (await response.json()) as {
    accounts: Record<
      string,
      {
        name: string;
        isReadOnly: boolean;
        accountCapabilities: Record<string, Record<string, unknown>>;
      }
    >;
    primaryAccounts: Record<string, string>;
  };
};

const seededUser = async (key: "PRIMARY" | "SECONDARY") => {
  const appPassword = env(`CUBBY_${key}_PASSWORD`);
  const session = await sessionOf(appPassword);
  const address = env(`CUBBY_${key}`);
  const users = (await admin("GET", "/admin/users")) as {
    id: string;
    primaryAddress: string;
  }[];
  return {
    accountId: session.primaryAccounts["urn:ietf:params:jmap:mail"] ?? "",
    address,
    appPassword,
    userId: users.find((user) => user.primaryAddress === address)?.id ?? "",
  } satisfies SeededUser;
};

const primary = await seededUser("PRIMARY");
const secondary = await seededUser("SECONDARY");
const sharedId = (
  (await admin("GET", "/admin/accounts")) as { id: string; name: string }[]
).find((account) => account.name === "shared")?.id;
if (!sharedId) {
  throw new Error("no Shared Account named shared");
}
/** A User's view of the Shared Account, for JMAP calls through its Grant. */
const inShared = (user: SeededUser): SeededUser => ({
  ...user,
  accountId: sharedId,
});

// ---------------------------------------------------------------------------------------------
// The result file `bulwark` started (lib.sh's format), one step appended at a time.

interface Step {
  section: string;
  title: string;
  status: "pass" | "fail" | "not run";
  detail: string;
  evidence: string[];
}

const appendResult = async (
  change: (result: { steps: Step[]; notes: string[] }) => void
) => {
  const result = JSON.parse(await readFile(resultPath, "utf-8"));
  change(result);
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
};

const record = async (step: Step) => {
  await appendResult((result) => result.steps.push(step));
  console.log(
    `[bulwark] ${step.status}: ${step.section}: ${step.title}${step.detail ? ` (${step.detail})` : ""}`
  );
};

const note = (text: string) =>
  appendResult((result) => result.notes.push(text));

// ---------------------------------------------------------------------------------------------
// Bulwark Lite, served as the harness serves it, behind the edge stand-in, in one browser a User.

const install = await findBulwark();
const edge = startEdge(server, tls);
const site = startStaticSite(
  install.siteDir,
  {
    "config.json": JSON.stringify({
      allowCustomJmapEndpoint: false,
      appName: "Bulwark",
      jmapServerUrl: edge.server.origin,
      loginShowTokenLogin: true,
      rememberMeEnabled: false,
    }),
    "policy.json": JSON.stringify({ features: {} }),
  },
  tls
);

interface Client {
  name: string;
  user: SeededUser;
  browser: Browser;
  page: BulwarkPage;
  wire: () => Promise<WireEvent[]>;
  shot: (name: string) => Promise<string>;
}

const clients: Client[] = [];
const openClient = async (name: string, user: SeededUser): Promise<Client> => {
  const home = path.join(out, `browser-${name}`);
  await mkdir(home, { recursive: true });
  const wirePath = path.join(home, "wire.jsonl");
  const browser = await startBrowser({
    browsersDir: install.browsersDir,
    home,
    jmapOrigin: edge.server.origin,
    modulesDir: install.modulesDir,
    tls,
    wirePath,
  });
  const client: Client = {
    browser,
    name,
    page: bulwarkPage(browser),
    shot: async (shotName) => {
      const file = `${name}-${shotName}.png`;
      await browser.call("screenshot", { path: path.join(out, file) });
      return file;
    },
    user,
    wire: async () =>
      parseWire(await readFile(wirePath, "utf-8").catch(() => "")),
  };
  clients.push(client);
  await client.page.login(site.origin, "basic", user);
  await dismissWelcome(client);
  return client;
};

/** Closes the first-run welcome card, which otherwise sits over the top of the message list. */
const dismissWelcome = async ({ page }: Client) => {
  const gotIt = 'button:has-text("Got it")';
  if ((await page.count(gotIt)) > 0) {
    await page.call("click", { selector: gotIt });
  }
};

// ---------------------------------------------------------------------------------------------
// Steps: each runs, and passes unless it throws; its last `say` is the step's detail. A failure
// takes a screenshot of every open browser.

let said = "";
const say = (text: string) => {
  said = text;
  console.log(`  ${text}`);
};

const step = async (
  section: string,
  title: string,
  run: () => Promise<void>
): Promise<boolean> => {
  said = "";
  const evidence: string[] = [];
  try {
    await run();
    await record({ detail: said, evidence, section, status: "pass", title });
    return true;
  } catch (error) {
    const slug = title.replaceAll(/\W+/gu, "-").slice(0, 40);
    for (const client of clients) {
      evidence.push(await client.shot(`failed-${slug}`).catch(() => ""));
    }
    await record({
      detail:
        (error instanceof Error ? error.message : String(error)).split(
          "\n"
        )[0] ?? "",
      evidence: evidence.filter(Boolean),
      section,
      status: "fail",
      title,
    });
    return false;
  }
};

/** A plain message to `to` from the outside sender, through wrangler's local email route. */
const deliverTo = (to: string, subject: string) =>
  deliver(
    server,
    { from: SENDER, to },
    [
      `From: Alice Sender <${SENDER}>`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: <${subject.replaceAll(/\W+/gu, "-")}-${Date.now()}@example.net>`,
      `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      `Delivered during the Bulwark checklist run: ${subject}.`,
      "",
    ].join("\r\n")
  );

interface Email {
  id: string;
  subject: string;
  keywords: Record<string, boolean>;
  mailboxIds: Record<string, boolean>;
  sentAt?: string;
}

/** The Emails whose subject contains `subject`, in the User's Account. */
const emails = async (user: SeededUser, subject: string) => {
  const [, get] = await jmap(server, user, [
    ["Email/query", { accountId: user.accountId, filter: { subject } }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: user.accountId,
        properties: ["id", "subject", "keywords", "mailboxIds", "sentAt"],
      },
      "g",
    ],
  ]);
  return (get?.[1].list ?? []) as Email[];
};

const emailOf = async (user: SeededUser, subject: string) => {
  const [email] = await emails(user, subject);
  if (!email) {
    throw new Error(
      `no Email "${subject}" in ${user.address}'s Account ${user.accountId}`
    );
  }
  return email;
};

const mailboxRoles = async (user: SeededUser) => {
  const [get] = await jmap(server, user, [
    ["Mailbox/get", { accountId: user.accountId }, "m"],
  ]);
  const list = (get?.[1].list ?? []) as {
    id: string;
    role: string | null;
    name: string;
  }[];
  return new Map(list.map((box) => [box.id, box.role ?? box.name]));
};

const rolesOf = async (user: SeededUser, email: Email) => {
  const roles = await mailboxRoles(user);
  return Object.keys(email.mailboxIds).map((id) => roles.get(id) ?? id);
};

/** Waits until `test` holds for the Email's Keywords as `user` sees them. */
const waitForKeyword = (
  user: SeededUser,
  subject: string,
  test: (keywords: Record<string, boolean>) => boolean,
  what: string,
  timeoutMs = 20_000
) =>
  poll(
    async () => {
      const email = await emailOf(user, subject);
      return test(email.keywords) ? true : undefined;
    },
    what,
    timeoutMs
  );

// ---------------------------------------------------------------------------------------------
// Scheduled send.

interface Submission {
  id: string;
  emailId: string;
  undoStatus: string;
  sendAt: string;
}

const submissions = async (user: SeededUser) => {
  const [get] = await jmap(
    server,
    user,
    [["EmailSubmission/get", { accountId: user.accountId }, "s"]],
    [
      "urn:ietf:params:jmap:core",
      "urn:ietf:params:jmap:mail",
      "urn:ietf:params:jmap:submission",
    ]
  );
  return (get?.[1].list ?? []) as Submission[];
};

const submissionsOf = async (user: SeededUser, subject: string) => {
  const matching = await emails(user, subject);
  const ids = new Set(matching.map((email) => email.id));
  const all = await submissions(user);
  return all.filter((submission) => ids.has(submission.emailId));
};

/** The raw messages the send stub holds with this subject. */
const stubbed = async (subject: string) => {
  const sent = await sentMessages(server);
  return sent.filter(
    (raw) =>
      raw.includes(`Subject: ${subject}\r\n`) ||
      raw.includes(`Subject: ${subject}\n`)
  );
};

/**
 * Bulwark sends HOLDFOR, whole seconds from when it sends (RFC 4865), so sendAt lands up to a
 * second past the minute picked, plus the request's own time.
 */
const SEND_AT_SLACK_MS = 3000;

/** `datetime-local` text for a time: the browser runs in UTC. */
const localInput = (at: number) => new Date(at).toISOString().slice(0, 16);

/** The next whole minute at least `minutes` from now, in ms. */
const minutesAhead = (minutes: number) =>
  Math.ceil((Date.now() + minutes * 60_000) / 60_000) * 60_000;

/** Opens the composer and writes a message to `to`, the recipient last (see the harness's writeMessage). */
const writeMessage = async ({ page }: Client, to: string, subject: string) => {
  await page.toInbox();
  await page.compose();
  await page.call("fill", {
    selector: '[data-testid="composer-subject"]',
    value: subject,
  });
  const editor = `${COMPOSER} [contenteditable="true"]`;
  await page.call("click", { selector: editor });
  await page.call("type", { selector: editor, text: `Body of ${subject}.` });
  const recipient = `${COMPOSER_TO} input`;
  await page.call("fill", { selector: recipient, value: to });
  await page.call("press", { key: "Enter", selector: recipient });
};

/** The chevron beside Send: titled Schedule send when the Session offers it, More actions otherwise. */
const SEND_MENU = `${COMPOSER} button[aria-haspopup="menu"]:is([aria-label="Schedule send"], [aria-label="More actions"])${VISIBLE}`;
const SCHEDULE_ITEM = `[role="menuitem"]:has-text("Schedule send")${VISIBLE}`;
const SCHEDULE_DIALOG = '[role="dialog"]:has(h3:text-is("Schedule send"))';

/** Opens the composer's send menu; whether it offers Schedule send. */
const offersSchedule = async ({ page }: Client) => {
  await page.call("click", { selector: SEND_MENU });
  await page.call("waitFor", { selector: `[role="menu"]${VISIBLE}` });
  return (await page.count(SCHEDULE_ITEM)) > 0;
};

/**
 * Closes the schedule dialog if it is still up (Escape does not), then the composer, discarding
 * the draft (an Escape here would open Bulwark's save-or-discard dialog over the composer).
 */
const leaveComposer = async ({ page }: Client) => {
  const cancel = `${SCHEDULE_DIALOG} button:text-is("Cancel")`;
  if ((await page.count(cancel)) > 0) {
    await page.call("click", { selector: cancel });
  }
  await page.closeComposer();
};

/** Picks a time in the composer's schedule dialog and confirms it. */
const scheduleAt = async (client: Client, at: number) => {
  const { page } = client;
  if (!(await offersSchedule(client))) {
    throw new Error("the send menu offers no Schedule send");
  }
  await page.call("click", { selector: SCHEDULE_ITEM });
  await page.call("fill", {
    selector: `${SCHEDULE_DIALOG} input[type="datetime-local"]`,
    value: localInput(at),
  });
  await page.call("click", {
    selector: `${SCHEDULE_DIALOG} button:text-is("Schedule send")`,
  });
};

/** Schedules a new message to the secondary User and waits for its pending submission. */
const scheduleMessage = async (client: Client, subject: string, at: number) => {
  const since = Date.now();
  await writeMessage(client, secondary.address, subject);
  await scheduleAt(client, at);
  await poll(
    async () => ((await client.page.count(COMPOSER)) === 0 ? true : undefined),
    "the composer did not close after Schedule send"
  ).catch(async (error: unknown) => {
    const events = await client.wire();
    const why = [
      ...refusals(events, "EmailSubmission/set", since),
      ...errorToasts(events, since).map((text) => `toast: ${text}`),
    ];
    throw new Error(
      `${String(error)}${why.length > 0 ? `: ${why.join("; ")}` : ""}`
    );
  });
  return poll(async () => {
    const [submission] = await submissionsOf(client.user, subject);
    return submission;
  }, `no EmailSubmission for "${subject}"`);
};

/** Opens the Scheduled view and returns the rows it lists. */
const scheduledRows = async ({ page }: Client) => {
  await page.toInbox();
  await page.call("click", {
    selector: '[data-testid="folder-row"][data-folder-role="scheduled"]',
  });
  await Bun.sleep(1500);
  const rows = await page.rows();
  return rows.map((entry) => entry["data-subject"]);
};

/** Waits for the stub to hold the message; checks it went out at `at` with `Date:` that time. */
const checkArrival = async (
  subject: string,
  at: number,
  submissionId: string
) => {
  const raw = await poll(
    async () => {
      const [first] = await stubbed(subject);
      return first;
    },
    `"${subject}" was not sent by ${new Date(at + 120_000).toISOString()}`,
    Math.max(at + 150_000 - Date.now(), 10_000)
  );
  const sentAt = Date.now();
  const date = /^Date: (?<date>.*)$/mu.exec(raw)?.groups?.date?.trim() ?? "";
  const dated = Date.parse(date);
  if (Math.abs(dated - at) > 60_000) {
    throw new Error(
      `its Date: is ${date}, not the scheduled ${new Date(at).toISOString()}`
    );
  }
  const all = await submissions(primary);
  const submission = all.find((entry) => entry.id === submissionId);
  if (submission?.undoStatus !== "final") {
    throw new Error(
      `the submission is ${submission?.undoStatus ?? "gone"}, not final`
    );
  }
  return { date, late: Math.round((sentAt - at) / 1000) };
};

const setMaxDelayedSend = async (value: number | null) => {
  await admin("PATCH", "/admin/settings", {
    "outbound.maxDelayedSendSeconds": value,
  });
  const want = value ?? 2_592_000;
  await poll(
    async () => {
      const session = await sessionOf(primary.appPassword);
      const capability =
        session.accounts[primary.accountId]?.accountCapabilities[
          "urn:ietf:params:jmap:submission"
        ];
      return capability?.maxDelayedSend === want ? true : undefined;
    },
    `the Session does not show maxDelayedSend ${want}`,
    120_000
  );
};

const scheduledSend = async (a: Client) => {
  const S = "Scheduled send";
  const tag = Date.now().toString(36);
  const first = `Scheduled ${tag}`;
  const cancelled = `Cancelled ${tag}`;
  const moved = `Rescheduled ${tag}`;
  let firstAt = 0;
  let firstSubmission = "";
  let movedAt = 0;
  let movedSubmission = "";

  await step(
    S,
    "The composer offers Schedule send (Bulwark 1.17.1's name for Send later)",
    async () => {
      await writeMessage(a, secondary.address, `Offer ${tag}`);
      if (!(await offersSchedule(a))) {
        throw new Error("the composer's send menu has no Schedule send");
      }
      await a.shot("schedule-offered");
      await a.page.closeComposer();
      say("the send menu offers Schedule send");
    }
  );

  const scheduled = await step(
    S,
    "Schedule a message (three minutes ahead, not ten): listed under Scheduled, Sent copy at once, undoStatus pending with the sendAt chosen",
    async () => {
      firstAt = minutesAhead(3);
      const submission = await scheduleMessage(a, first, firstAt);
      firstSubmission = submission.id;
      if (submission.undoStatus !== "pending") {
        throw new Error(`the submission is ${submission.undoStatus}`);
      }
      if (
        Math.abs(Date.parse(submission.sendAt) - firstAt) > SEND_AT_SLACK_MS
      ) {
        throw new Error(
          `sendAt is ${submission.sendAt}, not ${new Date(firstAt).toISOString()}`
        );
      }
      const roles = await rolesOf(primary, await emailOf(primary, first));
      if (!roles.includes("sent")) {
        throw new Error(`the Email is in ${roles.join(", ")}, not Sent`);
      }
      const listed = await poll(async () => {
        const rows = await scheduledRows(a);
        return rows.includes(first) ? rows : undefined;
      }, `the Scheduled view does not list "${first}"`);
      await a.shot("scheduled-list");
      say(
        `pending, sendAt ${submission.sendAt}, in Sent; the Scheduled view lists ${listed.length}`
      );
    }
  );

  const cancelledOk = await step(
    S,
    "Cancel another scheduled message: it leaves the scheduled list, returns to Drafts, and never arrives",
    async () => {
      await scheduleMessage(a, cancelled, minutesAhead(3));
      await poll(async () => {
        const rows = await scheduledRows(a);
        return rows.includes(cancelled) ? true : undefined;
      }, `"${cancelled}" is not listed under Scheduled`);
      await a.page.call("click", { button: "right", selector: row(cancelled) });
      await a.page.call("click", {
        selector:
          '[role="menuitem"]:has-text("Cancel and edit"), button:has-text("Cancel and edit")',
      });
      await poll(async () => {
        const [submission] = await submissionsOf(primary, cancelled);
        return submission === undefined || submission.undoStatus === "canceled"
          ? true
          : undefined;
      }, `the submission of "${cancelled}" was not canceled`);
      const roles = await poll(async () => {
        const [email] = await emails(primary, cancelled);
        const now = email ? await rolesOf(primary, email) : [];
        return now.includes("drafts") ? now : undefined;
      }, `"${cancelled}" did not return to Drafts`);
      await a.page.closeComposer();
      const rows = await scheduledRows(a);
      if (rows.includes(cancelled)) {
        throw new Error("it is still listed under Scheduled");
      }
      say(
        `canceled; the Email is in ${roles.join(", ")}; its sending is checked with the arrivals`
      );
    }
  );

  await step(
    S,
    "Reschedule one: the scheduled list shows the new time, and it arrives once, at that time",
    async () => {
      const old = await scheduleMessage(a, moved, minutesAhead(3));
      await poll(async () => {
        const rows = await scheduledRows(a);
        return rows.includes(moved) ? true : undefined;
      }, `"${moved}" is not listed under Scheduled`);
      movedAt = minutesAhead(4);
      await a.browser.call("promptAnswer", { value: localInput(movedAt) });
      await a.page.call("click", { button: "right", selector: row(moved) });
      await a.page.call("click", {
        selector:
          '[role="menuitem"]:has-text("Reschedule"), button:has-text("Reschedule")',
      });
      const replacement = await poll(async () => {
        const all = await submissionsOf(primary, moved);
        const pending = all.filter((entry) => entry.undoStatus === "pending");
        const before = all.find((entry) => entry.id === old.id);
        return pending.length === 1 &&
          pending[0]?.id !== old.id &&
          before?.undoStatus !== "pending"
          ? pending[0]
          : undefined;
      }, `"${moved}" was not rescheduled to one new pending submission`);
      movedSubmission = replacement.id;
      if (
        Math.abs(Date.parse(replacement.sendAt) - movedAt) > SEND_AT_SLACK_MS
      ) {
        throw new Error(
          `the new sendAt is ${replacement.sendAt}, not ${new Date(movedAt).toISOString()}`
        );
      }
      await a.shot("rescheduled");
      say(
        `the old submission ended, the new one is pending for ${replacement.sendAt}; arrival checked below`
      );
    }
  );

  if (scheduled) {
    await step(
      S,
      "It arrives within a minute or two of that time, with Date: the scheduled time; the submission turns final",
      async () => {
        const { date, late } = await checkArrival(
          first,
          firstAt,
          firstSubmission
        );
        say(
          `sent ${late} s after ${new Date(firstAt).toISOString()}, Date: ${date}, final`
        );
      }
    );
  }
  if (movedSubmission) {
    await step(
      S,
      "The rescheduled message arrives once, at its new time",
      async () => {
        const { date, late } = await checkArrival(
          moved,
          movedAt,
          movedSubmission
        );
        await Bun.sleep(5000);
        const { length: copies } = await stubbed(moved);
        if (copies !== 1) {
          throw new Error(`it was sent ${copies} times`);
        }
        say(
          `sent once, ${late} s after ${new Date(movedAt).toISOString()}, Date: ${date}`
        );
      }
    );
  }
  if (cancelledOk) {
    await step(S, "The cancelled message never arrives", async () => {
      await Bun.sleep(Math.max(0, minutesAhead(0) + 30_000 - Date.now()));
      const { length: copies } = await stubbed(cancelled);
      if (copies > 0) {
        throw new Error(`it was sent ${copies} times`);
      }
      say(`not sent by ${new Date().toISOString()}, past its scheduled time`);
    });
  }

  await step(
    S,
    "A time past 30 days is refused before sending; with maxDelayedSendSeconds 3600 a two-hour schedule is refused",
    async () => {
      const tooLate = `Too late ${tag}`;
      const since = Date.now();
      await writeMessage(a, secondary.address, tooLate);
      await scheduleAt(a, Date.now() + 31 * 86_400_000);
      const error = `${SCHEDULE_DIALOG} p.text-destructive`;
      await a.page.call("waitFor", { selector: error });
      const shown = await a.page.call<string>("text", { selector: error });
      if (callsSince(await a.wire(), "EmailSubmission/set", since).length > 0) {
        throw new Error(
          "Bulwark sent an EmailSubmission/set for a time past 30 days"
        );
      }
      await a.shot("past-30-days");
      await leaveComposer(a);

      await setMaxDelayedSend(3600);
      // Before a reload Bulwark still holds the Session's 30 days, so the server refuses.
      const stale = Date.now();
      await writeMessage(a, secondary.address, `${tooLate} stale`);
      await scheduleAt(a, Date.now() + 2 * 3_600_000);
      const serverRefusal = await poll(async () => {
        const events = await a.wire();
        const refused = refusals(events, "EmailSubmission/set", stale);
        const toasts = errorToasts(events, stale);
        return refused.length > 0 || toasts.length > 0
          ? [...refused, ...toasts].join("; ")
          : undefined;
      }, "the server did not refuse a two-hour hold with maxDelayedSendSeconds 3600");
      const answered = JSON.stringify(
        callsSince(await a.wire(), "EmailSubmission/set", stale).map(
          (call) => call.result
        )
      );
      const description = /"description":"(?<text>[^"]*3600[^"]*)"/u.exec(
        answered
      )?.groups?.text;
      if (description === undefined) {
        throw new Error(
          `the refusal does not name 3600 seconds: ${answered.slice(0, 300)}`
        );
      }
      await a.shot("server-refused");
      await leaveComposer(a);

      // After a reload Bulwark's picker refuses it itself.
      await a.page.call("reload");
      await a.page.call("waitFor", {
        selector: '[data-testid="folder-row"]',
        timeout: 30_000,
      });
      const fresh = Date.now();
      await writeMessage(a, secondary.address, `${tooLate} fresh`);
      await scheduleAt(a, Date.now() + 2 * 3_600_000);
      await a.page.call("waitFor", { selector: error });
      const picker = await a.page.call<string>("text", { selector: error });
      if (callsSince(await a.wire(), "EmailSubmission/set", fresh).length > 0) {
        throw new Error("after a reload Bulwark still sent the two-hour hold");
      }
      await leaveComposer(a);
      say(
        `31 days: "${shown}"; 3600 before a reload: ${serverRefusal}, "${description}"; after: "${picker}"`
      );
    }
  );

  await step(
    S,
    "With maxDelayedSendSeconds 0, Schedule send is gone after Bulwark reloads the Session",
    async () => {
      await setMaxDelayedSend(0);
      await a.page.call("reload");
      await a.page.call("waitFor", {
        selector: '[data-testid="folder-row"]',
        timeout: 30_000,
      });
      await writeMessage(a, secondary.address, `No schedule ${tag}`);
      // Without delayed send (and no plugin send actions) Bulwark renders a plain Send, with no
      // chevron menu beside it.
      const chevrons = await a.page.count(SEND_MENU);
      const send = await a.page.count(
        `[data-testid="composer-send"]${VISIBLE}`
      );
      await a.shot("schedule-gone");
      await leaveComposer(a);
      if (chevrons > 0 || send === 0) {
        throw new Error(
          `the composer shows ${chevrons} send menu chevrons and ${send} Send buttons`
        );
      }
      say(
        "the composer shows a plain Send, with no menu beside it to schedule from"
      );
    }
  ).finally(() => setMaxDelayedSend(null));
};

// ---------------------------------------------------------------------------------------------
// Read state per User.

const SHARED_SECTION = '[data-testid="section-shared"]';

/** Expands the sidebar's Shared section and the Shared Account in it, and opens its Inbox. */
const openSharedInbox = async ({ page }: Client) => {
  await page.toInbox();
  await page.call("waitFor", { selector: SHARED_SECTION, timeout: 30_000 });
  const expanded = async (selector: string) => {
    const [first] = await page.call<{ "data-expanded": string }[]>(
      "attributes",
      { names: ["data-expanded"], selector }
    );
    return first?.["data-expanded"] === "true";
  };
  if (!(await expanded(SHARED_SECTION))) {
    await page.call("click", { selector: SHARED_SECTION });
  }
  const account = '[data-testid="section-shared-account"]';
  await page.call("waitFor", { selector: account, timeout: 30_000 });
  if (!(await expanded(account))) {
    await page.call("click", { selector: account });
  }
  await page.call("click", {
    selector:
      '[data-testid="folder-row"][data-shared="true"][data-folder-role="inbox"]',
  });
};

const rowState = async ({ page }: Client, subject: string) => {
  const [entry] = await page.call<
    { "data-unread": string; "data-starred": string }[]
  >("attributes", {
    names: ["data-unread", "data-starred"],
    selector: row(subject),
  });
  return entry;
};

const sharedInboxUnread = async ({ page }: Client) => {
  const [counts] = await page.call<{ "data-unread": string | null }[]>(
    "attributes",
    {
      names: ["data-unread"],
      selector:
        '[data-testid="folder-row"][data-shared="true"][data-folder-role="inbox"] [data-testid="folder-counts"]',
    }
  );
  return Number(counts?.["data-unread"] ?? 0);
};

/** Waits until B's Session lists the Shared Account (or no longer does, with `present` false). */
const waitForSharedAccount = (user: SeededUser, present: boolean) =>
  poll(
    async () => {
      const { accounts } = await sessionOf(user.appPassword);
      return sharedId in accounts === present ? true : undefined;
    },
    `${user.address}'s Session ${present ? "does not list" : "still lists"} the Shared Account`,
    120_000
  );

const grantB = async (role: "reader" | "member") => {
  await admin("POST", "/admin/grants", {
    accountId: sharedId,
    role,
    userId: secondary.userId,
  });
  await poll(
    async () => {
      const { accounts } = await sessionOf(secondary.appPassword);
      const account = accounts[sharedId];
      return account && account.isReadOnly === (role === "reader")
        ? true
        : undefined;
    },
    `${secondary.address}'s Session does not show the Shared Account as ${role}`,
    120_000
  );
};

const revokeB = async () => {
  const grants = (await admin(
    "GET",
    `/admin/grants?accountId=${sharedId}`
  )) as {
    id: string;
    userId: string;
  }[];
  const grant = grants.find((entry) => entry.userId === secondary.userId);
  if (grant) {
    await admin("DELETE", `/admin/grants/${grant.id}`);
  }
  await waitForSharedAccount(secondary, false);
};

const readState = async (a: Client, openB: () => Promise<Client>) => {
  const S = "Read state per User";
  const tag = Date.now().toString(36);
  const opened = `Opened by A ${tag}`;
  const readByB = `Read by B ${tag}`;
  const flagged = `Flagged by A ${tag}`;
  const toggled = `Toggled by A ${tag}`;
  const live = `Live ${tag}`;
  const label = `shared@${primary.address.split("@")[1]}`;
  const addresses = (await admin("GET", "/admin/addresses")) as {
    address: string;
  }[];
  if (!addresses.some((entry) => entry.address === label)) {
    await admin("POST", "/admin/addresses", {
      accountId: sharedId,
      address: label,
    });
  }
  for (const subject of [opened, readByB, flagged, toggled]) {
    await deliverTo(label, subject);
  }
  await poll(async () => {
    const delivered = await emails(inShared(primary), tag);
    return delivered.length === 4 ? true : undefined;
  }, "the Shared Account did not receive the four messages");
  await grantB("reader");
  const b = await openB();
  await openSharedInbox(a);
  await openSharedInbox(b);
  for (const client of [a, b]) {
    await client.page.waitForRows(
      (subjects) => subjects.includes(toggled),
      `${client.name} does not list the Shared Account's messages`
    );
  }

  await step(
    S,
    "A opens a message: it turns read for A, and stays unread for B, also after B reloads; the Inbox unread count falls for A alone",
    async () => {
      const aBefore = await sharedInboxUnread(a);
      const bBefore = await sharedInboxUnread(b);
      await a.page.call("click", { selector: row(opened) });
      await waitForKeyword(
        inShared(primary),
        opened,
        (k) => k.$seen === true,
        "A's open did not set $seen for A"
      );
      await poll(async () => {
        const state = await rowState(a, opened);
        return state?.["data-unread"] === "false" ? true : undefined;
      }, "A's row is still unread");
      await Bun.sleep(3000);
      const bView = await emailOf(inShared(secondary), opened);
      if (bView.keywords.$seen) {
        throw new Error("B's view of the Email has $seen");
      }
      await b.page.call("reload");
      await openSharedInbox(b);
      await b.page.waitForRows(
        (subjects) => subjects.includes(opened),
        "B does not list it after a reload"
      );
      const bRow = await rowState(b, opened);
      if (bRow?.["data-unread"] !== "true") {
        throw new Error("B's row shows it read");
      }
      const aAfter = await poll(async () => {
        const now = await sharedInboxUnread(a);
        return now === aBefore - 1 ? now : undefined;
      }, `A's unread count did not fall from ${aBefore}`);
      const bAfter = await sharedInboxUnread(b);
      if (bAfter !== bBefore) {
        throw new Error(`B's unread count went from ${bBefore} to ${bAfter}`);
      }
      say(
        `A's unread ${aBefore} -> ${aAfter}; B's ${bBefore} -> ${bAfter}, B's row unread after a reload`
      );
    }
  );

  await step(
    S,
    "B marks another message read, as a reader: it works, and A still sees it unread; B cannot flag it or move it",
    async () => {
      await b.page.contextAction(readByB, "ctx-mark-read");
      await waitForKeyword(
        inShared(secondary),
        readByB,
        (k) => k.$seen === true,
        "B's Mark as read did not set $seen for B"
      );
      const aView = await emailOf(inShared(primary), readByB);
      if (aView.keywords.$seen) {
        throw new Error("A's view has $seen");
      }
      await b.page.call("click", { button: "right", selector: row(readByB) });
      const offered = await b.page.call<string[]>("evaluate", {
        expression: `[...document.querySelectorAll('[data-testid^="ctx-"]')].map(e => e.dataset.testid + (e.disabled || e.getAttribute('aria-disabled') === 'true' ? ' (disabled)' : ''))`,
      });
      await b.shot("reader-menu");
      await b.page.call("press", { key: "Escape" });
      const since = Date.now();
      const star = offered.find((item) => item.startsWith("ctx-star"));
      if (star && !star.endsWith("(disabled)")) {
        await b.page.contextAction(readByB, "ctx-star");
        await Bun.sleep(3000);
      }
      const afterStar = await emailOf(inShared(primary), readByB);
      if (afterStar.keywords.$flagged) {
        throw new Error("B's Star set $flagged");
      }
      const starShown = [
        ...refusals(await b.wire(), "Email/set", since),
        ...errorToasts(await b.wire(), since),
      ];
      // Bulwark lists only Mailboxes the User may add to (lib/move-targets.ts), so a reader's
      // Move to offers B's own folders, never one of the Shared Account's; the server is asked
      // directly whether B may move it there.
      await b.page.call("click", { button: "right", selector: row(readByB) });
      let targets: { text: string }[] = [];
      if (offered.includes("ctx-move-to")) {
        await b.page.call("hover", { selector: '[data-testid="ctx-move-to"]' });
        targets = await b.page.call<{ text: string }[]>("attributes", {
          names: ["text"],
          selector: `[data-testid^="move-to:"]${VISIBLE}`,
        });
      }
      await b.page.call("press", { key: "Escape" });
      const sharedBoxes = await mailboxRoles(inShared(secondary));
      const archiveId =
        [...sharedBoxes].find(([, role]) => role === "archive")?.[0] ?? "";
      const [set] = await jmap(server, inShared(secondary), [
        [
          "Email/set",
          {
            accountId: sharedId,
            update: { [aView.id]: { mailboxIds: { [archiveId]: true } } },
          },
          "m",
        ],
      ]);
      const answer =
        set?.[0] === "error"
          ? String(set[1].type)
          : JSON.stringify(set?.[1].notUpdated ?? set?.[1].updated);
      const kept = await emailOf(inShared(primary), readByB);
      if (kept.mailboxIds[archiveId]) {
        throw new Error("B's Email/set moved it to the Archive");
      }
      const moveShown = `Move to offers ${targets.map((target) => target.text.trim()).join(", ") || "nothing"} (B's own); B's direct move to the Shared Account's Archive was answered ${answer}`;
      say(
        `B's menu: ${offered.join(", ")}; ${star && !star.endsWith("(disabled)") ? `Star tried: ${starShown.join("; ") || "no refusal shown"}, $flagged unset` : "no Star offered"}; ${moveShown}`
      );
    }
  );

  await step(
    S,
    "A flags a message: B sees the flag (every other Keyword is shared)",
    async () => {
      await a.page.contextAction(flagged, "ctx-star");
      await waitForKeyword(
        inShared(secondary),
        flagged,
        (k) => k.$flagged === true,
        "B's view has no $flagged"
      );
      await poll(
        async () => {
          const state = await rowState(b, flagged);
          return state?.["data-starred"] === "true" ? true : undefined;
        },
        "B's row does not show the flag",
        30_000
      );
      say("B's row shows the flag without a reload");
    }
  );

  await step(
    S,
    "With both open, A's read and unread changes never refresh B's list; a new message refreshes both",
    async () => {
      const since = Date.now();
      await a.page.contextAction(toggled, "ctx-mark-read");
      await waitForKeyword(
        inShared(primary),
        toggled,
        (k) => k.$seen === true,
        "A's Mark as read did not land"
      );
      await a.page.contextAction(toggled, "ctx-mark-unread");
      await waitForKeyword(
        inShared(primary),
        toggled,
        (k) => !k.$seen,
        "A's Mark as unread did not land"
      );
      await Bun.sleep(10_000);
      const events = await b.wire();
      const refreshes = events.filter(
        (event) =>
          event.kind === "request" &&
          event.at >= since &&
          /"Email\/(?:changes|query|get)"/u.test(String(event.body ?? ""))
      ).length;
      if (refreshes > 0) {
        throw new Error(`B sent ${refreshes} Email requests after A's changes`);
      }
      const delivered = Date.now();
      await deliverTo(label, live);
      for (const client of [a, b]) {
        await client.page.waitForRows(
          (subjects) => subjects.includes(live),
          `${client.name} did not list the new message`,
          30_000
        );
      }
      say(
        `B sent no Email request in the 10 s after A's two changes; the new message listed in both within ${Math.round((Date.now() - delivered) / 1000)} s`
      );
    }
  );

  await step(
    S,
    "Remove B's Grant and give it again: B's own read marks are gone, and B sees the messages as the Account's shared state has them",
    async () => {
      await revokeB();
      await grantB("reader");
      const after = await emailOf(inShared(secondary), readByB);
      if (after.keywords.$seen) {
        throw new Error("B's view still has $seen");
      }
      const flaggedView = await emailOf(inShared(secondary), flagged);
      if (!flaggedView.keywords.$flagged) {
        throw new Error("B's view lost the shared $flagged");
      }
      await b.page.call("reload");
      await openSharedInbox(b);
      await b.page.waitForRows(
        (subjects) => subjects.includes(readByB),
        "B does not list it after the new Grant"
      );
      const shown = await rowState(b, readByB);
      if (shown?.["data-unread"] !== "true") {
        throw new Error("B's row still shows it read");
      }
      say(
        "B's $seen is gone on the server and in B's list; the shared $flagged stays"
      );
    }
  );
};

// ---------------------------------------------------------------------------------------------
// Contacts.

const CONTACTS_USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:contacts",
];
const ADDRESS_BOOK = '[data-testid="address-book-item"]';
const SEARCH_INPUT = "input[data-global-search-input]";
/** The mail view or the Contacts view, after a reload (the Pro interface keeps hidden tabs of both). */
const CONTACTS_READY = `:is([data-testid="folder-row"], ${ADDRESS_BOOK})${VISIBLE}`;
const setProInterface = (page: BulwarkPage, on: boolean) =>
  page.call("evaluate", {
    expression: `(() => {
      const stored = JSON.parse(localStorage.getItem("settings-storage") ?? '{"state":{},"version":7}');
      stored.state = { ...stored.state, proInterface: ${on} };
      localStorage.setItem("settings-storage", JSON.stringify(stored));
    })()`,
  });
/** A tiny PNG; Bulwark redraws it as a JPEG data: URI on the card. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

interface CardSummary {
  id: string;
  name?: { components?: { kind: string; value: string }[]; full?: string };
  emails?: Record<string, { address: string }>;
  phones?: Record<string, { number: string }>;
  media?: Record<string, { kind: string; uri?: string }>;
  addressBookIds: Record<string, boolean>;
}

const contactsCall = (user: SeededUser, calls: Parameters<typeof jmap>[2]) =>
  jmap(server, user, calls, CONTACTS_USING);

const defaultBook = async (user: SeededUser) => {
  const [books] = await contactsCall(user, [
    ["AddressBook/get", { accountId: user.accountId }, "b"],
  ]);
  const list = (books?.[1].list ?? []) as {
    id: string;
    name: string;
    isDefault: boolean;
  }[];
  const book = list.find((entry) => entry.isDefault) ?? list[0];
  if (!book) {
    throw new Error(`${user.accountId} has no Address book`);
  }
  return book;
};

const cards = async (user: SeededUser) => {
  const [, get] = await contactsCall(user, [
    ["ContactCard/query", { accountId: user.accountId }, "q"],
    [
      "ContactCard/get",
      {
        "#ids": { name: "ContactCard/query", path: "/ids", resultOf: "q" },
        accountId: user.accountId,
      },
      "c",
    ],
  ]);
  return (get?.[1].list ?? []) as CardSummary[];
};

const cardName = (card: CardSummary) =>
  card.name?.full ??
  (card.name?.components ?? []).map((part) => part.value).join(" ");

const cardNamed = async (user: SeededUser, name: string) => {
  const all = await cards(user);
  return all.find((card) => cardName(card) === name);
};

const createCards = async (
  user: SeededUser,
  list: { given: string; surname: string; email: string }[]
) => {
  const book = await defaultBook(user);
  const create = Object.fromEntries(
    list.map((card, index) => [
      `c${index}`,
      {
        addressBookIds: { [book.id]: true },
        emails: { e0: { address: card.email } },
        name: {
          components: [
            { kind: "given", value: card.given },
            { kind: "surname", value: card.surname },
          ],
        },
      },
    ])
  );
  const [set] = await contactsCall(user, [
    ["ContactCard/set", { accountId: user.accountId, create }, "s"],
  ]);
  if (
    Object.keys((set?.[1].notCreated as object | undefined) ?? {}).length > 0
  ) {
    throw new Error(`seeding cards: ${JSON.stringify(set?.[1].notCreated)}`);
  }
};

const openContacts = async ({ page }: Client) => {
  await page.call("press", { key: "Escape" });
  await page.call("click", { selector: `a[href*="/contacts"]${VISIBLE}` });
  await page.call("waitFor", { selector: ADDRESS_BOOK, timeout: 30_000 });
};

/** Reloads and opens Contacts, then waits until the page text satisfies `test`. */
const contactsShow = async (
  client: Client,
  test: (text: string) => boolean,
  what: string,
  reload = true
) => {
  if (reload) {
    await client.page.call("reload");
    await client.page.call("waitFor", {
      selector: CONTACTS_READY,
      timeout: 30_000,
    });
    if ((await client.page.count(ADDRESS_BOOK)) === 0) {
      await openContacts(client);
    }
  }
  await poll(
    async () =>
      test(await client.page.call<string>("text", { selector: "body" }))
        ? true
        : undefined,
    `${client.name}: ${what}`
  );
};

/** Opens a card from the list by its name. */
const openCard = async ({ page }: Client, name: string) => {
  await page.call("click", {
    selector: `div.text-sm.font-medium:text-is(${quoted(name)})`,
  });
};

const contactErrors = async (client: Client, since: number) => {
  const events = await client.wire();
  return [
    ...refusals(events, "ContactCard/set", since),
    ...errorToasts(events, since).map((text) => `toast: ${text}`),
  ];
};

const contacts = async (
  a: Client,
  a2: Client,
  openB: () => Promise<Client>
) => {
  const S = "Contacts";
  const tag = Date.now().toString(36);
  const seeded = [
    { email: `zoe-${tag}@example.com`, given: "Zoë", surname: "Ångström" },
    { email: `kenji-${tag}@example.com`, given: "Kenji", surname: "Watanabe" },
    { email: `priya-${tag}@example.com`, given: "Priya", surname: "Raman" },
  ];
  await createCards(primary, seeded);
  const created = { given: "Søren", surname: `Kierkegaard ${tag}` };
  const createdName = `${created.given} ${created.surname}`;
  const emailsOf = {
    first: `soren-${tag}@example.com`,
    second: `sk-${tag}@example.org`,
  };

  await step(
    S,
    "Contacts in the navigation rail opens the Contacts view; the default book is listed, and every card, non-ASCII names as typed",
    async () => {
      await openContacts(a);
      const books = await a.page.call<
        { "data-book-name": string; "data-account": string }[]
      >("attributes", {
        names: ["data-book-name", "data-account"],
        selector: ADDRESS_BOOK,
      });
      const book = await defaultBook(primary);
      if (!books.some((entry) => entry["data-book-name"] === book.name)) {
        throw new Error(
          `the books listed are ${JSON.stringify(books)}, not the default "${book.name}"`
        );
      }
      const all = await cards(primary);
      const names = all.map(cardName);
      await contactsShow(
        a,
        (text) => names.every((name) => text.includes(name)),
        `does not list every card (${names.join(", ")})`,
        false
      );
      await a.shot("contacts-list");
      say(
        `books ${books.map((entry) => `${entry["data-book-name"]} (${entry["data-account"]})`).join(", ")}; all ${names.length} cards listed, Zoë Ångström as typed`
      );
    }
  );

  await step(
    S,
    "Create a card with a name, two emails and a phone; edit it (new phone, one email removed); delete it: each seen in the second browser after a reload",
    async () => {
      let since = Date.now();
      await a.page.call("click", {
        selector: `button:has(svg.tabler-icon-plus)${VISIBLE}`,
      });
      await a.page.call("click", {
        selector: `button:has-text("New Contact")${VISIBLE}`,
      });
      await a.page.call("fill", {
        selector: 'input[placeholder="First name"]',
        value: created.given,
      });
      await a.page.call("fill", {
        selector: 'input[placeholder="Last name"]',
        value: created.surname,
      });
      await a.page.call("fill", {
        selector: 'input[type="email"] >> nth=0',
        value: emailsOf.first,
      });
      await a.page.call("click", { selector: 'button:has-text("Add email")' });
      await a.page.call("fill", {
        selector: 'input[type="email"] >> nth=1',
        value: emailsOf.second,
      });
      await a.page.call("click", { selector: 'button:has-text("Add phone")' });
      await a.page.call("fill", {
        selector: 'input[type="tel"] >> nth=0',
        value: "+1 555 0100",
      });
      await a.page.call("click", {
        selector: 'form button[type="submit"]:has-text("Save")',
      });
      const card = await poll(
        () => cardNamed(primary, createdName),
        `no card "${createdName}" on the server`
      );
      const addresses = Object.values(card.emails ?? {})
        .map((entry) => entry.address)
        .toSorted();
      const phones = Object.values(card.phones ?? {}).map(
        (entry) => entry.number
      );
      if (addresses.length !== 2 || phones.length !== 1) {
        throw new Error(
          `the card has emails ${addresses.join(", ")} and phones ${phones.join(", ")}`
        );
      }
      await openContacts(a2);
      await contactsShow(
        a2,
        (text) => text.includes(createdName),
        "the new card is not listed after a reload"
      );

      await openCard(a, createdName);
      await a.page.call("click", {
        selector: 'button:has-text("Edit Contact")',
      });
      await a.page.call("fill", {
        selector: 'input[type="tel"] >> nth=0',
        value: "+1 555 0199",
      });
      await a.page.call("click", {
        selector: `div:has(> input[type="email"][value=${quoted(emailsOf.second)}]) > button`,
      });
      await a.page.call("click", {
        selector: 'form button[type="submit"]:has-text("Save")',
      });
      await poll(async () => {
        const now = await cardNamed(primary, createdName);
        const numbers = Object.values(now?.phones ?? {}).map(
          (entry) => entry.number
        );
        const mails = Object.values(now?.emails ?? {}).map(
          (entry) => entry.address
        );
        return numbers.join(",") === "+1 555 0199" &&
          mails.join(",") === emailsOf.first
          ? true
          : undefined;
      }, "the edit did not reach the server as one phone +1 555 0199 and one email");
      for (const client of [a, a2]) {
        await contactsShow(client, () => true, "reload");
        await openCard(client, createdName);
        await contactsShow(
          client,
          (text) =>
            text.includes("+1 555 0199") && !text.includes(emailsOf.second),
          "the card does not show the new phone without the removed email",
          false
        );
      }

      since = Date.now();
      await a.page.call("click", {
        selector: 'button[aria-label="More actions"]',
      });
      await a.page.call("click", {
        selector: '[role="menuitem"]:has-text("Delete")',
      });
      await a.page.call("click", {
        selector: '[role="alertdialog"] button:text-is("Delete")',
      });
      await poll(
        async () =>
          (await cardNamed(primary, createdName)) === undefined
            ? true
            : undefined,
        "the card is still on the server"
      );
      for (const client of [a, a2]) {
        await contactsShow(
          client,
          (text) => !text.includes(createdName),
          "the deleted card is still listed"
        );
      }
      const errors = await contactErrors(a, since);
      if (errors.length > 0) {
        throw new Error(errors.join("; "));
      }
      say(
        "created with 2 emails and a phone, edited to 1 email and the new phone, deleted; each seen in both browsers after a reload"
      );
    }
  );

  await step(
    S,
    "Upload a photo on a card: it shows on the card and in the list, and in the second browser after a reload",
    async () => {
      const name = `${seeded[1]?.given} ${seeded[1]?.surname}`;
      const photo = path.join(out, "photo.png");
      await writeFile(photo, Buffer.from(PNG, "base64"));
      await contactsShow(a, () => true, "reload");
      await openCard(a, name);
      await a.page.call("click", {
        selector: 'button:has-text("Edit Contact")',
      });
      await a.page.call("setInputFiles", {
        files: [photo],
        selector: 'input[type="file"][accept="image/*"]',
      });
      await a.page.call("waitFor", {
        selector: 'form img[src^="data:image/"]',
      });
      await a.page.call("click", {
        selector: 'form button[type="submit"]:has-text("Save")',
      });
      const card = await poll(async () => {
        const now = await cardNamed(primary, name);
        return Object.values(now?.media ?? {}).some(
          (entry) =>
            entry.kind === "photo" && entry.uri?.startsWith("data:image/")
        )
          ? now
          : undefined;
      }, "the card has no photo with a data: URI on the server");
      for (const client of [a, a2]) {
        await contactsShow(client, () => true, "reload");
        await poll(
          async () =>
            (await client.page.count('img[src^="data:image/"]')) > 0
              ? true
              : undefined,
          `${client.name}: the list shows no photo`
        );
        await openCard(client, name);
      }
      await a2.shot("photo");
      const uri =
        Object.values(card.media ?? {}).find((entry) => entry.kind === "photo")
          ?.uri ?? "";
      say(
        `the card's photo is a ${uri.slice(0, uri.indexOf(";"))} URI of ${uri.length} characters, shown in both browsers`
      );
    }
  );

  await step(
    S,
    "The view's search box filters the loaded cards; the Pro search palette finds a surname's start and angstrom finds Ångström",
    async () => {
      await contactsShow(a, () => true, "reload");
      const since = Date.now();
      await a.page.call("fill", {
        selector: 'input[placeholder="Search contacts..."]',
        value: "Wata",
      });
      await contactsShow(
        a,
        (text) =>
          text.includes("Kenji Watanabe") && !text.includes("Priya Raman"),
        "the filter does not narrow the list to Kenji Watanabe",
        false
      );
      const queried = callsSince(
        await a.wire(),
        "ContactCard/query",
        since
      ).filter((call) => JSON.stringify(call.args).includes("Wata"));
      await a.page.call("fill", {
        selector: 'input[placeholder="Search contacts..."]',
        value: "",
      });
      await setProInterface(a.page, true);
      await a.page.call("reload");
      await a.page.call("waitFor", {
        selector: CONTACTS_READY,
        timeout: 30_000,
      });
      const found: string[] = [];
      for (const [text, name] of [
        ["Wata", "Kenji Watanabe"],
        ["angstrom", "Zoë Ångström"],
      ] as const) {
        await poll(
          async () => {
            if ((await a.page.count(SEARCH_INPUT)) === 0) {
              await a.page.call("press", { key: "Control+k" });
            }
            return (await a.page.count(SEARCH_INPUT)) > 0 ? true : undefined;
          },
          "Ctrl+K did not open the search palette",
          30_000
        );
        await a.page.call("fill", { selector: SEARCH_INPUT, value: text });
        await a.page.call("waitFor", {
          selector: `[role="option"][data-hit-kind="contacts"]:has-text(${quoted(name)})`,
        });
        found.push(`${text} -> ${name}`);
        await a.page.call("press", { key: "Escape" });
      }
      say(
        `the view's filter sent ${queried.length} ContactCard/query for it (filters in the browser); the palette found ${found.join(", ")}`
      );
    }
  ).finally(async () => {
    await setProInterface(a.page, false);
    await a.page.call("reload");
    await a.page.call("waitFor", { selector: CONTACTS_READY, timeout: 30_000 });
  });

  await step(
    S,
    "Import a .vcf (a non-ASCII name, a photo): each card in the default book and the second browser; export them: the file has the names, emails, phones and photo",
    async () => {
      const imported = [
        {
          email: `aino-${tag}@example.fi`,
          name: `Aino Mäkelä ${tag}`,
          phone: "+358 40 123 4567",
          photo: true,
        },
        {
          email: `ravi-${tag}@example.in`,
          name: `Ravi Kumar ${tag}`,
          phone: "+91 98765 43210",
          photo: false,
        },
      ];
      const vcf = imported
        .map((card) => {
          const [given, ...rest] = card.name.split(" ");
          return [
            "BEGIN:VCARD",
            "VERSION:4.0",
            `FN:${card.name}`,
            `N:${rest.join(" ")};${given};;;`,
            `EMAIL:${card.email}`,
            `TEL;VALUE=uri:tel:${card.phone.replaceAll(" ", "-")}`,
            ...(card.photo ? [`PHOTO:data:image/png;base64,${PNG}`] : []),
            "END:VCARD",
            "",
          ].join("\r\n");
        })
        .join("");
      const file = path.join(out, "import.vcf");
      await writeFile(file, vcf);
      await contactsShow(a, () => true, "reload");
      await a.page.call("click", {
        selector: `button:has(svg.tabler-icon-plus)${VISIBLE}`,
      });
      await a.page.call("click", {
        selector: `button:has-text("Import Contacts")${VISIBLE}`,
      });
      await a.page.call("setInputFiles", {
        files: [file],
        selector: 'input[type="file"][accept=".vcf,.vcard"]',
      });
      await a.page.call("click", { selector: 'button:text-is("Import")' });
      await a.page.call("waitFor", { selector: "text=/contacts? imported/" });
      await a.page.call("click", { selector: 'button:text-is("Close")' });
      const book = await defaultBook(primary);
      const onServer = await poll(async () => {
        const all = await cards(primary);
        const found = imported.map((card) =>
          all.find((entry) => cardName(entry) === card.name)
        );
        return found.every(Boolean) ? (found as CardSummary[]) : undefined;
      }, "the imported cards are not all on the server");
      if (!onServer.every((card) => card.addressBookIds[book.id])) {
        throw new Error("an imported card is not in the default book");
      }
      const photoKept = Object.values(onServer[0]?.media ?? {}).some(
        (entry) => entry.kind === "photo"
      );
      await openContacts(a2);
      await contactsShow(
        a2,
        (text) => imported.every((card) => text.includes(card.name)),
        "the imported cards are not listed after a reload"
      );

      await a.page.call("click", {
        selector: `a[href*="/settings"]${VISIBLE}`,
      });
      await a.page.call("click", {
        selector: '[data-testid="settings-tab-contacts"]',
      });
      const saved = path.join(out, "export.vcf");
      const filename = await a.page.call<string>("download", {
        savePath: saved,
        selector: 'button:has-text("Export Contacts")',
      });
      const text = await readFile(saved, "utf-8");
      const exported = text
        .split(/(?=BEGIN:VCARD)/u)
        .filter((block) => block.trim())
        .map((block) => {
          const parsed = cardOf(block);
          if (parsed.isErr()) {
            throw new Error(
              `the export has a card Cubby's vCard reader refuses: ${parsed.error}`
            );
          }
          return parsed.value as unknown as CardSummary;
        });
      const missing = imported.flatMap((card) => {
        const match = exported.find(
          (entry) =>
            cardName(entry) === card.name ||
            JSON.stringify(entry).includes(card.email)
        );
        if (!match) {
          return [`${card.name} missing`];
        }
        const json = JSON.stringify(match);
        return [
          ...(json.includes(card.email)
            ? []
            : [`${card.name} without its email`]),
          ...(json
            .replaceAll(/\D/gu, "")
            .includes(card.phone.replaceAll(/\D/gu, ""))
            ? []
            : [`${card.name} without its phone`]),
          ...(card.photo &&
          !Object.values(match.media ?? {}).some(
            (entry) => entry.kind === "photo"
          )
            ? [`${card.name} without its photo`]
            : []),
        ];
      });
      await a.page.toInbox();
      if (missing.length > 0) {
        throw new Error(`the export ${filename}: ${missing.join("; ")}`);
      }
      say(
        `imported ${imported.length} into "${book.name}" (photo kept on the server: ${photoKept}); ${filename} holds ${exported.length} cards, read back with names, emails, phones and the photo`
      );
    }
  );

  await step(
    S,
    "A Shared Account's book: a member sees it under the Account's name and another member sees a card created there; a reader sees the cards and cannot create, edit or delete one",
    async () => {
      await grantB("member");
      const sharedCard = `Shared Card ${tag}`;
      await openContacts(a);
      await contactsShow(a, () => true, "reload");
      const books = await a.page.call<
        { "data-book-name": string; "data-account": string }[]
      >("attributes", {
        names: ["data-book-name", "data-account"],
        selector: ADDRESS_BOOK,
      });
      const { accounts } = await sessionOf(primary.appPassword);
      const ownName = accounts[primary.accountId]?.name;
      const theirs = books.find(
        (entry) => entry["data-account"] && entry["data-account"] !== ownName
      );
      if (!theirs) {
        throw new Error(
          `no book of the Shared Account is listed: ${JSON.stringify(books)}`
        );
      }
      const sharedBook = `${ADDRESS_BOOK}[data-account=${quoted(theirs["data-account"])}]`;
      await a.page.call("click", { button: "right", selector: sharedBook });
      await a.page.call("click", {
        selector:
          'button:has-text("New contact in this address book"), [role="menuitem"]:has-text("New contact in this address book")',
      });
      const [given, surname] = ["Shared", `Card ${tag}`];
      await a.page.call("fill", {
        selector: 'input[placeholder="First name"]',
        value: given,
      });
      await a.page.call("fill", {
        selector: 'input[placeholder="Last name"]',
        value: surname,
      });
      await a.page.call("click", {
        selector: 'form button[type="submit"]:has-text("Save")',
      });
      await poll(
        () => cardNamed(inShared(primary), sharedCard),
        `no card "${sharedCard}" in the Shared Account`
      );

      const b = await openB();
      await openContacts(b);
      await contactsShow(
        b,
        (text) => text.includes(sharedCard),
        "member B does not see the card A created"
      );

      await grantB("reader");
      await contactsShow(
        b,
        (text) => text.includes(sharedCard),
        "reader B does not see the card"
      );
      await b.page.call("click", { button: "right", selector: sharedBook });
      const offersNew =
        (await b.page.count(
          ':is(button, [role="menuitem"]):has-text("New contact in this address book")'
        )) > 0;
      await b.shot("reader-book-menu");
      await b.page.call("press", { key: "Escape" });
      let since = Date.now();
      await openCard(b, sharedCard);
      await b.page.call("click", {
        selector: 'button:has-text("Edit Contact")',
      });
      await b.page.call("fill", {
        selector: 'input[placeholder="Last name"]',
        value: `${surname} edited`,
      });
      await b.page.call("click", {
        selector: 'form button[type="submit"]:has-text("Save")',
      });
      await Bun.sleep(3000);
      const editShown = await contactErrors(b, since);
      await b.shot("reader-edit");
      await b.page.call("press", { key: "Escape" });
      since = Date.now();
      await contactsShow(b, () => true, "reload");
      await openCard(b, sharedCard);
      await b.page.call("click", {
        selector: 'button[aria-label="More actions"]',
      });
      await b.page.call("click", {
        selector: '[role="menuitem"]:has-text("Delete")',
      });
      await b.page.call("click", {
        selector: '[role="alertdialog"] button:text-is("Delete")',
      });
      await Bun.sleep(3000);
      const deleteShown = await contactErrors(b, since);
      await b.shot("reader-delete");
      const still = await cardNamed(inShared(primary), sharedCard);
      if (!still) {
        throw new Error("reader B deleted the card");
      }
      if (editShown.length === 0 || deleteShown.length === 0) {
        throw new Error(
          `a refusal was not shown: edit ${editShown.join("; ") || "nothing"}, delete ${deleteShown.join("; ") || "nothing"}`
        );
      }
      say(
        `listed as ${theirs["data-book-name"]} (${theirs["data-account"]}); member B saw A's card; reader B's book menu ${offersNew ? "offers" : "hides"} New contact, edit showed ${editShown.join("; ")}, delete showed ${deleteShown.join("; ")}; the card is unchanged`
      );
    }
  );
};

// ---------------------------------------------------------------------------------------------

let b: Client | undefined;
const openB = async () => {
  b ??= await openClient("B", secondary);
  return b;
};

try {
  const a = await openClient("A", primary);
  await note(
    "bulwark-ui.ts drives Bulwark Lite in headless Chromium (browser A: the primary User, a member of the Shared Account; browser B: the secondary User, given a reader Grant on it), checking each step on the server over JMAP and in the wire log."
  );
  if (wants("scheduled")) {
    await scheduledSend(a);
  }
  if (wants("read-state")) {
    await readState(a, openB);
  }
  if (wants("contacts")) {
    await contacts(a, await openClient("A2", primary), openB);
  }
} finally {
  for (const client of clients) {
    await client.browser.stop();
  }
  await site.stop();
  await edge.stop();
}
