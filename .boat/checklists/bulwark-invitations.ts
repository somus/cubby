// docs/checklists/bulwark.md's calendar invitations, between two test Users of the test deployment
// (docs/ops/test-deployment.md), driven in Bulwark Lite's headless Chromium with the conformance
// harness's browser driver and page steps. Each outcome is checked over JMAP: the messages the
// server sends as iTIP (RFC 6047 iMIP), read raw from the recipient's Account. The wrapper
// `bulwark-invitations` makes and revokes the two app passwords; this reads them from:
//
//   CUBBY_ORIGIN                   the deployment's JMAP origin
//   CUBBY_ALICE, CUBBY_ALICE_PASSWORD, CUBBY_BOB, CUBBY_BOB_PASSWORD
//
// It writes a result file in the drivers' format to $CUBBY_RUN/checklists/bulwark-invitations/.
/* oxlint-disable no-await-in-loop -- one browser page per User, driven one step at a time */
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { startBrowser } from "../../packages/conformance/src/bulwark/browser";
import type { Browser } from "../../packages/conformance/src/bulwark/browser";
import {
  BULWARK_VERSION,
  findBulwark,
} from "../../packages/conformance/src/bulwark/install";
import {
  bulwarkPage,
  quoted,
  row,
  VISIBLE,
} from "../../packages/conformance/src/bulwark/page";
import type { BulwarkPage } from "../../packages/conformance/src/bulwark/page";
import { startStaticSite } from "../../packages/conformance/src/bulwark/static";
import { poll } from "../../packages/conformance/src/mail";
import { createTls } from "../../packages/conformance/src/tls";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set; run this through bulwark-invitations`);
  }
  return value;
};

const origin = env("CUBBY_ORIGIN");
const runDir = process.env.CUBBY_RUN ?? path.join(os.homedir(), "cubby-run");
const out = path.join(runDir, "checklists", "bulwark-invitations");
await mkdir(out, { recursive: true });
const resultPath = path.join(out, "result.json");

/** How long a message the server sends may take to reach the other User's Inbox. */
const MAIL_WAIT_MS = 180_000;

// ---------------------------------------------------------------------------------------------
// The two Users over JMAP.

interface User {
  name: string;
  address: string;
  password: string;
  accountId: string;
  downloadUrl: string;
}

const USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:calendars",
];

const authorization = (user: Pick<User, "address" | "password">) =>
  `Basic ${Buffer.from(`${user.address}:${user.password}`).toString("base64")}`;

const openUser = async (name: string, key: string): Promise<User> => {
  const address = env(`CUBBY_${key}`);
  const password = env(`CUBBY_${key}_PASSWORD`);
  const response = await fetch(new URL("/.well-known/jmap", origin), {
    headers: { authorization: authorization({ address, password }) },
  });
  if (!response.ok) {
    throw new Error(`${address}'s Session: HTTP ${response.status}`);
  }
  const session = (await response.json()) as {
    primaryAccounts: Record<string, string>;
    downloadUrl: string;
  };
  return {
    accountId: session.primaryAccounts["urn:ietf:params:jmap:mail"] ?? "",
    address,
    downloadUrl: session.downloadUrl,
    name,
    password,
  };
};

type Invocation = [string, Record<string, unknown>, string];

const jmap = async (user: User, calls: Invocation[]) => {
  const response = await fetch(new URL("/jmap/api", origin), {
    body: JSON.stringify({ methodCalls: calls, using: USING }),
    headers: {
      authorization: authorization(user),
      "content-type": "application/json",
    },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`JMAP: HTTP ${response.status} ${await response.text()}`);
  }
  const body = (await response.json()) as { methodResponses: Invocation[] };
  return body.methodResponses;
};

interface Email {
  id: string;
  subject: string;
  blobId: string;
  receivedAt: string;
  mailboxIds: Record<string, boolean>;
  "header:Authentication-Results:asText"?: string | null;
}

/** The Emails in the User's Account whose subject contains `text`, oldest first. */
const emails = async (user: User, text: string) => {
  const [, get] = await jmap(user, [
    [
      "Email/query",
      {
        accountId: user.accountId,
        filter: { subject: text },
        sort: [{ isAscending: true, property: "receivedAt" }],
      },
      "q",
    ],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: user.accountId,
        properties: [
          "id",
          "subject",
          "blobId",
          "receivedAt",
          "mailboxIds",
          "header:Authentication-Results:asText",
        ],
      },
      "g",
    ],
  ]);
  return (get?.[1].list ?? []) as Email[];
};

const mailboxRole = async (user: User, role: string) => {
  const [get] = await jmap(user, [
    ["Mailbox/get", { accountId: user.accountId }, "m"],
  ]);
  const list = (get?.[1].list ?? []) as { id: string; role: string | null }[];
  return list.find((box) => box.role === role)?.id ?? "";
};

/** The raw message, as the User's Account stores it. */
const raw = async (user: User, email: Email) => {
  const url = user.downloadUrl
    .replace("{accountId}", user.accountId)
    .replace("{blobId}", email.blobId)
    .replace("{type}", "message/rfc822")
    .replace("{name}", "message.eml");
  const response = await fetch(url, {
    headers: { authorization: authorization(user) },
  });
  if (!response.ok) {
    throw new Error(`download: HTTP ${response.status}`);
  }
  return response.text();
};

/** The iCalendar text of a raw message: its text/calendar part, unfolded, base64 decoded. */
const calendarPart = (message: string) => {
  const parts = message.split(/\r?\n--/u);
  const part = parts.find((entry) =>
    /content-type:\s*text\/calendar/iu.test(entry)
  );
  if (!part) {
    return "";
  }
  const [head = "", ...rest] = part.split(/\r?\n\r?\n/u);
  const body = rest.join("\n\n");
  const text = /content-transfer-encoding:\s*base64/iu.test(head)
    ? Buffer.from(body.replaceAll(/\s+/gu, ""), "base64").toString("utf-8")
    : body;
  return text.replaceAll(/\r?\n[ \t]/gu, "");
};

/** One iCalendar property's value (the first), or "". */
const property = (ics: string, name: string) =>
  new RegExp(`^${name}(?:;[^:\\r\\n]*)?:(?<value>.*)$`, "mu")
    .exec(ics)
    ?.groups?.value?.trim() ?? "";

/** Waits for the `index`th message (0-based, oldest first) whose subject has `text`, and its iCalendar. */
const waitForMessage = async (user: User, text: string, index: number) => {
  const email = await poll(
    async () => {
      const found = await emails(user, text);
      return found[index];
    },
    `${user.name}'s Account has no message ${index + 1} with "${text}" in its subject`,
    MAIL_WAIT_MS
  );
  const message = await raw(user, email);
  return { email, ics: calendarPart(message), message };
};

interface CalendarEventSummary {
  id: string;
  uid: string;
  title: string;
  start: string;
  participants?: Record<
    string,
    { participationStatus?: string; email?: string; calendarAddress?: string }
  >;
}

const events = async (user: User, title: string) => {
  const [, get] = await jmap(user, [
    ["CalendarEvent/query", { accountId: user.accountId }, "q"],
    [
      "CalendarEvent/get",
      {
        "#ids": { name: "CalendarEvent/query", path: "/ids", resultOf: "q" },
        accountId: user.accountId,
        properties: ["id", "uid", "title", "start", "participants"],
      },
      "g",
    ],
  ]);
  return ((get?.[1].list ?? []) as CalendarEventSummary[]).filter(
    (event) => event.title === title
  );
};

// ---------------------------------------------------------------------------------------------
// The result file (lib.sh's format) and the steps.

interface Step {
  section: string;
  title: string;
  status: "pass" | "fail" | "not run";
  detail: string;
  evidence: string[];
}

const head = await Bun.$`git rev-parse --short HEAD`.quiet().text();
const result = {
  checklist: "bulwark",
  client: `Bulwark Lite ${BULWARK_VERSION}`,
  commit: head.trim(),
  date: new Date().toISOString().slice(0, 10),
  notes: [
    `bulwark-invitations.ts against ${origin}: alice and bob, each in a headless Chromium, with app passwords made for the run`,
  ],
  os: `${os.type()} ${os.release()}`,
  steps: [] as Step[],
};
const save = () =>
  writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);

let said = "";
const say = (text: string) => {
  said = text;
  console.log(`  ${text}`);
};

interface Client {
  user: User;
  browser: Browser;
  page: BulwarkPage;
}
const clients: Client[] = [];

const SECTION = "Calendar invitations";

const step = async (title: string, run: () => Promise<void>) => {
  said = "";
  let status: Step["status"] = "pass";
  let detail = "";
  const evidence: string[] = [];
  try {
    await run();
    detail = said;
  } catch (error) {
    status = "fail";
    detail =
      (error instanceof Error ? error.message : String(error)).split("\n")[0] ??
      "";
    for (const client of clients) {
      const file = `${client.user.name}-failed-${result.steps.length + 1}.png`;
      await client.browser
        .call("screenshot", { path: path.join(out, file) })
        .then(() => evidence.push(file))
        .catch(() => null);
    }
  }
  result.steps.push({ detail, evidence, section: SECTION, status, title });
  await save();
  console.log(
    `[bulwark-invitations] ${status}: ${title}${detail ? ` (${detail})` : ""}`
  );
  return status === "pass";
};

// ---------------------------------------------------------------------------------------------
// Bulwark Lite on a local origin, pointed at the deployment.

const tls = await createTls(path.join(out, "tls"), []);
const install = await findBulwark();
const site = startStaticSite(
  install.siteDir,
  {
    "config.json": JSON.stringify({
      allowCustomJmapEndpoint: false,
      appName: "Bulwark",
      jmapServerUrl: origin,
      loginShowTokenLogin: true,
      rememberMeEnabled: false,
    }),
    "policy.json": JSON.stringify({ features: {} }),
  },
  tls
);

const openClient = async (user: User): Promise<Client> => {
  const home = path.join(out, `browser-${user.name}`);
  await mkdir(home, { recursive: true });
  const browser = await startBrowser({
    browsersDir: install.browsersDir,
    home,
    jmapOrigin: origin,
    modulesDir: install.modulesDir,
    tls,
    wirePath: path.join(home, "wire.jsonl"),
  });
  const client = { browser, page: bulwarkPage(browser), user };
  clients.push(client);
  await client.page.login(site.origin, "basic", {
    accountId: user.accountId,
    address: user.address,
    appPassword: user.password,
    userId: "",
  });
  const gotIt = 'button:has-text("Got it")';
  if ((await client.page.count(gotIt)) > 0) {
    await client.page.call("click", { selector: gotIt });
  }
  return client;
};

const openCalendar = async ({ page }: Client) => {
  await page.call("press", { key: "Escape" });
  await page.call("click", { selector: `a[href*="/calendar"]${VISIBLE}` });
  await page.call("waitFor", {
    selector: `button[aria-label="Create event"]${VISIBLE}`,
    timeout: 30_000,
  });
};

const MODAL =
  '[role="dialog"]:is([aria-label="Create event"], [aria-label="Edit event"])';

/**
 * Opens the event from the calendar grid (the browser runs in UTC) and its edit form. A month
 * cell's event button carries the same aria-label as a week block but no data-calendar-event.
 */
const editEvent = async ({ page }: Client, title: string) => {
  await page.call("click", {
    selector: `button[aria-label^=${quoted(`${title},`)}]${VISIBLE}`,
  });
  await page.call("click", {
    selector: `button[aria-label="Edit event"]${VISIBLE}`,
  });
  await page.call("waitFor", { selector: MODAL });
};

const hhmm = (at: Date) => at.toISOString().slice(11, 16);

// ---------------------------------------------------------------------------------------------

const alice = await openUser("alice", "ALICE");
const bob = await openUser("bob", "BOB");
const title = `Checklist sync ${Date.now().toString(36)}`;
// Today, two whole hours ahead (the week view shows today); tomorrow morning when that passes 22:00.
const now = new Date();
const start = new Date(now);
start.setUTCMinutes(0, 0, 0);
start.setUTCHours(start.getUTCHours() + 2);
if (start.getUTCDate() !== now.getUTCDate() || start.getUTCHours() > 22) {
  start.setUTCDate(now.getUTCDate() + 1);
  start.setUTCHours(10);
}

try {
  const a = await openClient(alice);
  const b = await openClient(bob);
  let request = { ics: "" };

  const invited = await step(
    "As alice, create an event with bob as attendee, send invitations checked: bob's Inbox has the invitation with a text/calendar REQUEST part, and nothing new is in alice's Sent",
    async () => {
      const sentId = await mailboxRole(alice, "sent");
      const sentCount = async () => {
        const [query] = await jmap(alice, [
          [
            "Email/query",
            {
              accountId: alice.accountId,
              calculateTotal: true,
              filter: { inMailbox: sentId },
            },
            "q",
          ],
        ]);
        return Number(query?.[1].total ?? 0);
      };
      const sentBefore = await sentCount();
      await openCalendar(a);
      await a.page.call("click", {
        selector: `button[aria-label="Create event"]${VISIBLE}`,
      });
      await a.page.call("waitFor", { selector: MODAL });
      const quick = 'input[placeholder="Add title"]';
      if ((await a.page.count(quick)) > 0) {
        await a.page.call("click", {
          selector: 'button:has-text("More options")',
        });
        await a.page.call("waitFor", { selector: MODAL });
      }
      await a.page.call("fill", {
        selector: `${MODAL} input[placeholder="Title"]`,
        value: title,
      });
      const day = start.toISOString().slice(0, 10);
      const end = new Date(start.getTime() + 3_600_000);
      await a.page.call("fill", {
        selector: `${MODAL} input[type="date"] >> nth=0`,
        value: day,
      });
      await a.page.call("fill", {
        selector: `${MODAL} input[type="time"] >> nth=0`,
        value: hhmm(start),
      });
      await a.page.call("fill", {
        selector: `${MODAL} input[type="date"] >> nth=1`,
        value: day,
      });
      await a.page.call("fill", {
        selector: `${MODAL} input[type="time"] >> nth=1`,
        value: hhmm(end),
      });
      const attendee = `${MODAL} input[placeholder="Add email address or search contacts"]`;
      await a.page.call("fill", { selector: attendee, value: bob.address });
      await a.page.call("press", { key: "Enter", selector: attendee });
      await a.page.call("waitFor", { selector: "#sendInvitations" });
      const checked = await a.page.call<boolean>("evaluate", {
        expression: `document.querySelector("#sendInvitations")?.checked === true`,
      });
      if (!checked) {
        await a.page.call("click", { selector: "#sendInvitations" });
      }
      await a.page.call("click", {
        selector: `${MODAL} button:text-is("Save")`,
      });
      const [created] = await poll(async () => {
        const found = await events(alice, title);
        return found.length > 0 ? found : undefined;
      }, `alice has no event "${title}"`);
      const message = await waitForMessage(bob, title, 0);
      request = message;
      const method = property(message.ics, "METHOD");
      if (method !== "REQUEST") {
        throw new Error(
          `bob's message "${message.email.subject}" carries METHOD ${method || "none"}`
        );
      }
      if (!/content-type:\s*text\/plain/iu.test(message.message)) {
        throw new Error("the invitation has no text/plain part");
      }
      const sentAfter = await sentCount();
      if (sentAfter !== sentBefore) {
        throw new Error(`alice's Sent went from ${sentBefore} to ${sentAfter}`);
      }
      say(
        `"${message.email.subject}" reached bob with a text part and METHOD:REQUEST (UID ${created?.uid}, SEQUENCE ${property(message.ics, "SEQUENCE") || "0"}); alice's Sent unchanged at ${sentBefore}`
      );
    }
  );

  await step(
    "Bob's copy passed DMARC: Authentication-Results shows dmarc=pass for the test Domain",
    async () => {
      if (!invited) {
        throw new Error("no invitation reached bob");
      }
      const [email] = await emails(bob, title);
      const results = email?.["header:Authentication-Results:asText"] ?? "";
      const domain = alice.address.split("@")[1] ?? "";
      if (
        !new RegExp(
          `dmarc=pass[^;]*header\\.from=${domain.replaceAll(".", "\\.")}`,
          "u"
        ).test(results)
      ) {
        throw new Error(`Authentication-Results: ${results || "none"}`);
      }
      say(
        `Authentication-Results: ${results.replaceAll(/\s+/gu, " ").slice(0, 200)}`
      );
    }
  );

  /** Whether the user's copy of the event shows bob accepted. */
  const bobAccepted = async (user: User) => {
    const found = await events(user, title);
    return found.some((event) =>
      Object.values(event.participants ?? {}).some(
        (participant) =>
          (participant.email === bob.address ||
            participant.calendarAddress === `mailto:${bob.address}`) &&
          participant.participationStatus === "accepted"
      )
    );
  };

  const accepted = await step(
    "As bob, open the invitation in the mail view and accept it: the event is in bob's calendar, and alice's Inbox gets the REPLY with bob as the one ATTENDEE",
    async () => {
      if (!invited) {
        throw new Error("no invitation reached bob");
      }
      await b.page.toInbox();
      const [email] = await emails(bob, title);
      await b.page.call("click", { selector: row(email?.subject ?? "") });
      // Cubby files the invitation into bob's calendar on delivery. Until the banner has found
      // that copy, Accept takes Bulwark's import path, which fails on the existing UID.
      await b.page.call("waitFor", {
        selector: `text="Already in your calendar"${VISIBLE}`,
        timeout: 30_000,
      });
      await b.page.call("click", {
        selector: `button:text-is("Accept")${VISIBLE}`,
        timeout: 30_000,
      });
      const [mine] = await poll(
        async () => ((await bobAccepted(bob)) ? events(bob, title) : undefined),
        `bob's calendar has no "${title}" he accepted`
      );
      const reply = await waitForMessage(alice, title, 0);
      const method = property(reply.ics, "METHOD");
      const attendees = [
        ...reply.ics.matchAll(/^ATTENDEE[^:\r\n]*:(?<value>.*)$/gmu),
      ].map((match) => match.groups?.value?.trim() ?? "");
      if (
        method !== "REPLY" ||
        attendees.length !== 1 ||
        !attendees[0]?.toLowerCase().includes(bob.address)
      ) {
        throw new Error(
          `alice's "${reply.email.subject}" is METHOD ${method} with ATTENDEE ${attendees.join(", ")}`
        );
      }
      const status = /^ATTENDEE[^\r\n]*PARTSTAT=(?<status>[A-Z-]+)/mu.exec(
        reply.ics
      )?.groups?.status;
      // Not a step of the checklist: whether the REPLY reached alice's own copy of the event.
      const applied = await poll(
        async () => ((await bobAccepted(alice)) ? true : undefined),
        "alice's copy does not show bob accepted"
      ).catch(() => false);
      say(
        `bob's calendar has it (UID ${mine?.uid}); alice got "${reply.email.subject}", METHOD:REPLY, one ATTENDEE ${attendees[0]} PARTSTAT=${status}; alice's copy ${applied ? "shows" : "does not show"} bob accepted`
      );
    }
  );

  await step(
    "As alice, move the event an hour: bob gets an updated REQUEST, SEQUENCE one higher; delete it: bob gets a CANCEL",
    async () => {
      if (!invited) {
        throw new Error("no invitation reached bob");
      }
      const before = Number(property(request.ics, "SEQUENCE") || "0");
      await openCalendar(a);
      await editEvent(a, title);
      const later = new Date(start.getTime() + 3_600_000);
      await a.page.call("fill", {
        selector: `${MODAL} input[type="time"] >> nth=0`,
        value: hhmm(later),
      });
      await a.page.call("fill", {
        selector: `${MODAL} input[type="time"] >> nth=1`,
        value: hhmm(new Date(later.getTime() + 3_600_000)),
      });
      await a.page.call("click", {
        selector: `${MODAL} button:text-is("Save")`,
      });
      const update = await waitForMessage(bob, title, 1);
      const sequence = Number(property(update.ics, "SEQUENCE") || "0");
      if (
        property(update.ics, "METHOD") !== "REQUEST" ||
        sequence !== before + 1
      ) {
        throw new Error(
          `bob's "${update.email.subject}" is METHOD ${property(update.ics, "METHOD")} SEQUENCE ${sequence}, after ${before}`
        );
      }
      // A VTIMEZONE has DTSTARTs of its own; the event's is the one after BEGIN:VEVENT.
      const moved = property(
        update.ics.slice(update.ics.indexOf("BEGIN:VEVENT")),
        "DTSTART"
      );
      if (!moved.includes(`T${hhmm(later).replace(":", "")}00`)) {
        throw new Error(
          `bob's "${update.email.subject}" has DTSTART ${moved}, not ${hhmm(later)} UTC`
        );
      }

      await editEvent(a, title).catch(async () => {
        await openCalendar(a);
        await editEvent(a, title);
      });
      // The footer's "Delete event" gives way to an inline confirm whose button has the same text.
      await a.page.call("click", {
        selector: `${MODAL} button:text-is("Delete event")`,
      });
      await a.page.call("waitFor", {
        selector: `${MODAL} :text("Are you sure you want to delete this event?")`,
      });
      await a.page.call("click", {
        selector: `${MODAL} button:text-is("Delete event")`,
      });
      const cancel = await waitForMessage(bob, title, 2);
      if (property(cancel.ics, "METHOD") !== "CANCEL") {
        throw new Error(
          `bob's "${cancel.email.subject}" is METHOD ${property(cancel.ics, "METHOD")}`
        );
      }
      say(
        `"${update.email.subject}": METHOD:REQUEST, SEQUENCE ${before} -> ${sequence}, DTSTART ${moved}; "${cancel.email.subject}": METHOD:CANCEL, SEQUENCE ${property(cancel.ics, "SEQUENCE")}${accepted ? "" : " (bob had not accepted)"}`
      );
    }
  );
} finally {
  for (const client of clients) {
    await client.browser
      .call("screenshot", {
        path: path.join(out, `${client.user.name}-final.png`),
      })
      .catch(() => null);
    await client.browser.stop();
  }
  await site.stop();
  await save();
}
