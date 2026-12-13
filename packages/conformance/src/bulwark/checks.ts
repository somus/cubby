// The Bulwark run's checks, in the order they run. Each acts through Bulwark's UI
// (src/bulwark/page.ts) and checks the outcome on the server through the JMAP API, on the page, and
// in the wire log of what Bulwark sent and what Cubby answered (src/bulwark/wire.ts).
/* oxlint-disable no-await-in-loop -- one browser page, driven one step at a time */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  checkListedOnce,
  checkNoAllMail,
  checkSavedReport,
  checkSentCopies,
  listsAll,
  listsOnly,
} from "../client-checks";
import type { ClientCheck, ClientStage } from "../client-checks";
import {
  deliver,
  findEmail,
  jmap,
  poll,
  ROLE_MAILBOXES,
  waitForMailboxes,
} from "../mail";
import { SENDER } from "../messages";
import type { FixtureMessage } from "../messages";
import type { SeededUser } from "../seed";
import type { RunContext } from "../suite";
import {
  ALL_MAIL_VIEW,
  COMPOSER,
  COMPOSER_TO,
  folder,
  INBOX,
  quoted,
  row,
  VISIBLE,
} from "./page";
import type { BulwarkPage, FolderRow } from "./page";
import {
  callErrors,
  callsSince,
  errorToasts,
  eventSourceUrl,
  loginProbeFailed,
  refusals,
  sessionScheme,
  transportProblems,
  uploadsSince,
} from "./wire";
import type { WireEvent } from "./wire";

const SENT_SUBJECT = "Sent from Bulwark";
const SENT_BODY = "Hello from Bulwark over JMAP.";
const EDITED_IDENTITY_NAME = "Primary (edited in Bulwark)";
/** Over the attachment cap Cubby advertises (maxSizeAttachmentsPerEmail), under maxSizeUpload. */
const LARGE_ATTACHMENT_BYTES = 6 * 1024 * 1024;
/** How long a message delivered while Bulwark runs may take to be listed. */
const LIVE_WAIT_MS = 30_000;
/** How long each of the Shared Account's settings tabs is given to load. */
const TAB_SETTLE_MS = 2500;

const WEB_PUSH_UNSUPPORTED =
  "Bulwark Lite has no Web Push (its LITE-README lists web push notifications among what needs the Node.js server), so the full edition's PushSubscription with types [EmailDelivery] through its relay (lib/web-push.ts) cannot be driven here";

/** The settings Bulwark's own integration suite seeds for its All mail view (one account). */
const ALL_MAIL_SETTINGS = {
  enableCrossAllView: true,
  enableUnifiedMailbox: true,
  includeGroupInUnified: true,
  unifiedCrossAccount: false,
};

const CONTACTS_USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:contacts",
];

/** The cards seeded in the primary Account's default AddressBook; the first is searched for. */
const SEEDED_CARDS = [
  { email: "zoe@example.com", given: "Zoë", surname: "Ångström" },
  { email: "priya@example.com", given: "Priya", surname: "Raman" },
  { email: "kenji@example.com", given: "Kenji", surname: "Watanabe" },
];
/** The first seeded card, which the search check looks up by its surname. */
const SEARCHED = { name: "Zoë Ångström", word: "Ångström" };

/** The card created through Bulwark's New Contact form. */
const CREATED_CARD = {
  email: "soren@example.com",
  given: "Søren",
  surname: "Kierkegaard",
};

const ADDRESS_BOOK = '[data-testid="address-book-item"]';
/** The Pro interface's global search palette input. */
const SEARCH_INPUT = "input[data-global-search-input]";

/** Roles whose Mailboxes Bulwark's All mail view leaves out (lib/unified-mailbox.ts). */
const NOT_IN_ALL_MAIL = new Set(["junk", "sent", "archive", "trash", "drafts"]);

/** What the checks act on and read from. */
export interface BulwarkRun {
  context: RunContext;
  stage: ClientStage;
  page: BulwarkPage;
  /** Where Bulwark Lite is served. */
  siteOrigin: string;
  /** The wire log so far. */
  wire: () => Promise<WireEvent[]>;
}

const schemeOf = (run: BulwarkRun) =>
  run.context.mode === "basic" ? "Basic" : "Bearer";

const subjectsOf = (messages: FixtureMessage[]) =>
  messages.map((message) => message.subject);

const serverMailboxes = async ({ context }: BulwarkRun) => {
  const { primary } = context.fixtures;
  const [get] = await jmap(context.server, primary, [
    ["Mailbox/get", { accountId: primary.accountId }, "m"],
  ]);
  return (get?.[1].list ?? []) as {
    id: string;
    name: string;
    role: string | null;
  }[];
};

const keywords = async ({ context }: BulwarkRun, subject: string) => {
  const email = await findEmail(
    context.server,
    context.fixtures.primary,
    subject
  );
  return email?.keywords ?? {};
};

const waitForKeywords = (
  run: BulwarkRun,
  subject: string,
  test: (current: Record<string, boolean>) => boolean,
  what: string
) =>
  poll(
    async () => (test(await keywords(run, subject)) ? true : undefined),
    what
  );

/** Throws, naming how, if Cubby refused a `name` call Bulwark made since `since`. */
const checkNotRefused = async (
  run: BulwarkRun,
  name: string,
  since: number
) => {
  const refused = refusals(await run.wire(), name, since);
  if (refused.length > 0) {
    throw new Error(`${name} was refused: ${refused.join(", ")}`);
  }
};

/** Throws unless Bulwark's Session request (its Authorization scheme, `sent`) used `scheme`. */
const checkSessionScheme = (sent: string | undefined, scheme: string) => {
  if (sent === scheme) {
    return;
  }
  const what = sent === undefined ? "no request" : sent || "no Authorization";
  throw new Error(
    `Bulwark did not fetch /.well-known/jmap with ${scheme} (it sent ${what})`
  );
};

/** Login, Session discovery, the folder list and the Inbox listing. */
const sessionChecks = (run: BulwarkRun): ClientCheck[] => {
  const { context, page, stage } = run;
  return [
    {
      // Session discovery at the configured server's /.well-known/jmap, with the mode's scheme.
      id: "connect",
      run: async () => {
        await page.login(
          run.siteOrigin,
          context.mode,
          context.fixtures.primary
        );
        const events = await run.wire();
        checkSessionScheme(sessionScheme(events), schemeOf(run));
        if (loginProbeFailed(events)) {
          await stage.notes.add(
            "Lite first tries Stalwart's token login (POST /api/auth); Cubby has no such route and no CORS on it, so the preflight fails and Bulwark falls back to the form's credentials"
          );
        }
      },
    },
    {
      id: "mailbox-tree",
      needs: ["connect"],
      run: async () => {
        let folders: FolderRow[] = [];
        const names = () => folders.map((entry) => entry["data-folder-name"]);
        await poll(async () => {
          folders = await page.ownFolders();
          const listed = new Set(names());
          return ROLE_MAILBOXES.every((name) => listed.has(name))
            ? true
            : undefined;
        }, "role Mailboxes").catch(() => {
          throw new Error(
            `the sidebar does not list every role Mailbox: ${names().join(", ")}`
          );
        });
        const shown = folders.map(
          (entry) =>
            `${entry["data-folder-name"]} (shown as ${entry.text.split("\n")[0]})`
        );
        await stage.notes.add(`sidebar: ${shown.join(" | ")}`);
        checkListedOnce(names());
      },
    },
    {
      // Cubby keeps no All Mail Mailbox (ADR 0011, docs/adr/0011-no-stored-all-mail-mailbox.md).
      id: "no-all-mail",
      needs: ["mailbox-tree"],
      run: async () => {
        const folders = await page.ownFolders();
        await checkNoAllMail(
          context,
          stage,
          folders.map((entry) => entry["data-folder-name"])
        );
      },
    },
    {
      // The Folders header's context menu, "New folder...".
      id: "create-mailbox",
      needs: ["mailbox-tree"],
      run: async () => {
        await page.call("click", {
          button: "right",
          selector: 'button[data-section-name="Folders"]',
        });
        await page.call("click", {
          selector: '[data-testid="mailbox-new-folder"]',
        });
        await page.call("fill", {
          selector: '[role="dialog"] input[placeholder="Folder name"]',
          value: "Projects",
        });
        await page.call("click", {
          selector: '[role="dialog"] button[type="submit"]',
        });
        await page.call("waitFor", {
          selector: folder("data-folder-name", "Projects"),
        });
        await poll(async () => {
          const boxes = await serverMailboxes(run);
          return boxes.some((box) => box.name === "Projects")
            ? true
            : undefined;
        }, "the server has no Projects Mailbox");
      },
    },
    {
      id: "list-messages",
      needs: ["mailbox-tree"],
      run: async () => {
        await page.call("click", { selector: INBOX });
        await page.waitForRows(
          (listed) => listsAll(listed, subjectsOf(stage.inbound)),
          "the Inbox does not list every delivered subject"
        );
      },
    },
  ];
};

/** Reading each fixture message, its attachment, and search. */
const readingChecks = (run: BulwarkRun): ClientCheck[] => {
  const { page, stage } = run;
  const { attachment, html, nonAscii, plain } = stage;
  return [
    {
      id: "read-plain",
      needs: ["list-messages"],
      run: () => page.openMessage(plain, page.plainBody),
    },
    {
      // HTML is rendered sanitised in a sandboxed frame.
      id: "read-html",
      needs: ["list-messages"],
      run: () => page.openMessage(html, page.htmlBody),
    },
    {
      // The attachment chip's Download button: a fetch of the downloadUrl with Authorization.
      id: "read-attachment",
      needs: ["list-messages"],
      run: async () => {
        await page.openMessage(attachment, page.plainBody);
        const chip =
          '[data-testid="attachment"][data-attachment-name="report.txt"]';
        await page.call("hover", { selector: chip });
        const saved = path.join(stage.home, "saved");
        await mkdir(saved, { recursive: true });
        const name = await page.call<string>("download", {
          savePath: path.join(saved, "report.txt"),
          selector: `${chip} button[title="Download"]`,
        });
        if (name !== "report.txt") {
          throw new Error(`the download was named ${quoted(name)}`);
        }
        await checkSavedReport(saved, "Bulwark");
      },
    },
    {
      // Encoded-word Subject and From, quoted-printable UTF-8 body.
      id: "read-non-ascii",
      needs: ["list-messages"],
      run: async () => {
        await page.openMessage(nonAscii, page.plainBody);
        const shown = await page.call<string>("text", { selector: "body" });
        const missing = [nonAscii.subject, "Jürgen Müller"].filter(
          (text) => !shown.includes(text)
        );
        if (missing.length > 0) {
          throw new Error(
            `the page does not show ${missing.map(quoted).join(", ")}`
          );
        }
      },
    },
    {
      // Bulwark's search box sends Email/query with a text filter.
      id: "search",
      needs: ["list-messages"],
      run: async () => {
        const box = 'input[placeholder^="Search mail"]';
        const search = async (text: string, only?: FixtureMessage) => {
          await page.call("fill", { selector: box, value: text });
          await page.call("press", { key: "Enter", selector: box });
          if (only) {
            await page.waitForRows(
              (listed) => listsOnly(listed, only.subject),
              `searching ${quoted(text)} does not list only "${only.subject}"`
            );
          }
        };
        await search("Grüße", nonAscii);
        await search(plain.bodyWord, plain);
        await search("");
        await page.toInbox();
        await page.waitForRows(
          (listed) => listsAll(listed, subjectsOf(stage.inbound)),
          "the Inbox does not list every message after the search"
        );
      },
    },
  ];
};

/** Keywords, moves, and a message delivered while Bulwark runs. */
const actionChecks = (run: BulwarkRun): ClientCheck[] => {
  const { context, page, stage } = run;
  const { server } = context;
  const { primary } = context.fixtures;
  const { attachment, html, live, plain } = stage;
  return [
    {
      // The list's context menu: Mark as unread, Mark as read, Star.
      id: "flag-and-read",
      needs: ["list-messages"],
      run: async () => {
        await waitForKeywords(
          run,
          plain.subject,
          (current) => current.$seen === true,
          `opening "${plain.subject}" did not set $seen`
        );
        await page.contextAction(plain.subject, "ctx-mark-unread");
        await waitForKeywords(
          run,
          plain.subject,
          (current) => !current.$seen,
          `"${plain.subject}" still has $seen after Mark as unread`
        );
        await page.contextAction(plain.subject, "ctx-mark-read");
        await page.contextAction(plain.subject, "ctx-star");
        await waitForKeywords(
          run,
          plain.subject,
          (current) => current.$seen === true && current.$flagged === true,
          `"${plain.subject}" does not have $seen and $flagged`
        );
      },
    },
    {
      // The context menu's "Move to" submenu; Bulwark replaces mailboxIds as a whole.
      id: "move",
      needs: ["list-messages", "create-mailbox"],
      run: async () => {
        const [projects] = await page.call<FolderRow[]>("attributes", {
          names: ["data-mailbox-id"],
          selector: folder("data-folder-name", "Projects"),
        });
        const target = `move-to:${projects?.["data-mailbox-id"] ?? ""}`;
        await page.call("click", {
          button: "right",
          selector: row(plain.subject),
        });
        await page.call("hover", { selector: '[data-testid="ctx-move-to"]' });
        await page.call("click", {
          selector: `[data-testid=${quoted(target)}]`,
        });
        await waitForMailboxes(server, primary, plain.subject, ["Projects"]);
      },
    },
    {
      id: "archive",
      needs: ["list-messages"],
      run: async () => {
        await page.hoverAction(html.subject, "archive");
        await waitForMailboxes(server, primary, html.subject, ["Archive"]);
      },
    },
    {
      id: "delete",
      needs: ["list-messages"],
      run: async () => {
        await page.hoverAction(attachment.subject, "delete");
        await waitForMailboxes(server, primary, attachment.subject, ["Trash"]);
      },
    },
    {
      // Nothing is clicked: Bulwark must list the message from its EventSource connection.
      id: "live-update",
      needs: ["list-messages"],
      run: async () => {
        await page.toInbox();
        await deliver(server, { from: SENDER, to: primary.address }, live.raw);
        await page.waitForRows(
          (listed) => listed.includes(live.subject),
          "the message delivered while Bulwark runs was not listed",
          LIVE_WAIT_MS
        );
        const stream = eventSourceUrl(await run.wire());
        if (!stream) {
          throw new Error(
            "the message was listed, but Bulwark never opened the Session's eventSourceUrl"
          );
        }
        await stage.notes.add(`EventSource: ${new URL(stream).search}`);
      },
    },
  ];
};

/**
 * Fills the open composer with a message to `to`, and attaches a small file. The recipient goes in
 * last: committing it with Enter makes Bulwark refocus the To field on a timer, which would take
 * the rest of the body's keystrokes if it fired while the body was being typed.
 */
const writeMessage = async (run: BulwarkRun, to: string) => {
  const { page, stage } = run;
  await page.call("fill", {
    selector: '[data-testid="composer-subject"]',
    value: SENT_SUBJECT,
  });
  const editor = `${COMPOSER} [contenteditable="true"]`;
  await page.call("click", { selector: editor });
  await page.call("type", { selector: editor, text: SENT_BODY });
  const recipient = `${COMPOSER_TO} input`;
  await page.call("fill", { selector: recipient, value: to });
  await page.call("press", { key: "Enter", selector: recipient });
  const file = path.join(stage.home, "notes-attachment.txt");
  await writeFile(file, "Attached by Bulwark.\n");
  await page.attach(file);
};

/** Waits for the attachment's upload since `since`, and throws if Cubby refused it. */
const waitForUpload = async (run: BulwarkRun, since: number) => {
  const [upload] = await poll(async () => {
    const answered = uploadsSince(await run.wire(), since);
    return answered.length > 0 ? answered : undefined;
  }, "Bulwark did not upload the attachment");
  const status = upload?.status ?? 0;
  if (status >= 300) {
    throw new Error(`the attachment upload was answered ${status}`);
  }
};

/** Why the composer did not close after Send: refused submissions and error toasts. */
const sendMiss = async (run: BulwarkRun, error: unknown, since: number) => {
  const events = await run.wire();
  const refused = refusals(events, "EmailSubmission/set", since);
  return [
    error instanceof Error ? error.message : String(error),
    ...(refused.length > 0
      ? [`EmailSubmission/set: ${refused.join(", ")}`]
      : []),
    ...errorToasts(events, since).map((text) => `toast: ${text}`),
  ].join("; ");
};

/** Sending, and attaching more than can be sent. */
const composerChecks = (run: BulwarkRun): ClientCheck[] => {
  const { context, page, stage } = run;
  return [
    {
      // The composer, with a small attachment (an upload to the uploadUrl), to the secondary User.
      id: "send",
      needs: ["connect"],
      run: async () => {
        await page.toInbox();
        const since = Date.now();
        await page.compose();
        await writeMessage(run, context.fixtures.secondary.address);
        await waitForUpload(run, since);
        await page.call("click", {
          selector: `[data-testid="composer-send"]${VISIBLE}`,
        });
        await poll(
          async () => ((await page.count(COMPOSER)) === 0 ? true : undefined),
          "the composer did not close after Send"
        ).catch(async (error: unknown) => {
          throw new Error(await sendMiss(run, error, since));
        });
        await checkSentCopies(context, stage, SENT_SUBJECT);
      },
    },
    {
      // A 6 MiB file is over the attachment cap Cubby advertises (maxSizeAttachmentsPerEmail,
      // the send cap) but under maxSizeUpload: Bulwark must refuse it when it is attached, not
      // upload it and fail at send.
      id: "large-attachment",
      needs: ["connect"],
      run: async () => {
        await page.toInbox();
        const big = path.join(stage.home, "large-attachment.bin");
        await writeFile(big, new Uint8Array(LARGE_ATTACHMENT_BYTES));
        await page.compose();
        const since = Date.now();
        await page.attach(big);
        const toast = await poll(
          async () =>
            errorToasts(await run.wire(), since).find((text) =>
              text.includes("exceed the server's limit")
            ),
          "Bulwark did not warn that the attachment is over the server's limit",
          10_000
        );
        await stage.notes.add(`attaching 6 MiB: ${toast}`);
        if (uploadsSince(await run.wire(), since).length > 0) {
          throw new Error("Bulwark warned, but uploaded the file anyway");
        }
        await page.closeComposer();
      },
    },
  ];
};

interface IdentitySummary {
  name: string;
  textSignature: string;
  htmlSignature: string;
}

/** The name and both signatures of the Account's first Identity, from an Identity/get response. */
const identityFields = (list: IdentitySummary[]) =>
  list
    .slice(0, 1)
    .flatMap((identity) => [
      identity.name,
      identity.textSignature,
      identity.htmlSignature,
    ]);

/** Checks the edited Identity on the server: the new name, and "" for each blank signature. */
const checkIdentity = async ({ context }: BulwarkRun) => {
  const { primary } = context.fixtures;
  const [get] = await jmap(context.server, primary, [
    ["Identity/get", { accountId: primary.accountId }, "i"],
  ]);
  const have = identityFields((get?.[1].list ?? []) as IdentitySummary[]);
  const want = [EDITED_IDENTITY_NAME, "", ""];
  if (JSON.stringify(have) !== JSON.stringify(want)) {
    throw new Error(
      `the Identity's name and signatures are ${JSON.stringify(have)}, not ${JSON.stringify(want)}`
    );
  }
};

/** The subjects Bulwark's All mail should list, and how many of them are unread, from the server. */
const expectedAllMail = async (run: BulwarkRun) => {
  const { primary } = run.context.fixtures;
  const boxes = await serverMailboxes(run);
  const included = new Set(
    boxes
      .filter((box) => !(box.role && NOT_IN_ALL_MAIL.has(box.role)))
      .map((box) => box.id)
  );
  const [, got] = await jmap(run.context.server, primary, [
    ["Email/query", { accountId: primary.accountId }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: primary.accountId,
        properties: ["id", "subject", "mailboxIds", "keywords"],
      },
      "g",
    ],
  ]);
  const emails = (
    (got?.[1].list ?? []) as {
      id: string;
      subject: string;
      mailboxIds: Record<string, boolean>;
      keywords: Record<string, boolean>;
    }[]
  ).filter((email) =>
    Object.keys(email.mailboxIds).some((id) => included.has(id))
  );
  return {
    accountId: primary.accountId,
    emails,
    subjects: emails.map((email) => email.subject).toSorted(),
    unread: emails.filter((email) => !email.keywords.$seen).length,
  };
};

/**
 * What Bulwark asked for and got back since `since`: each Email/query by Mailbox, with when its
 * answer arrived (ms after `since`; the All mail click at `clicked`), its Account (`own` for the
 * User's, as Mailbox ids are per Account), its filter, its other arguments (position, anchor, sort,
 * collapseThreads and the rest) and the ids, position and total
 * it got, then the server's id and Mailboxes for each message All mail should list. A missing row
 * then shows whether Bulwark's filter left its Mailbox out, the server's answer left the message
 * out, or a later answer for another Mailbox replaced the list.
 */
const allMailTrace = async (
  run: BulwarkRun,
  since: number,
  clicked: number,
  want: Awaited<ReturnType<typeof expectedAllMail>>
) => {
  const queries = callsSince(await run.wire(), "Email/query", since)
    .filter((call) =>
      JSON.stringify(call.args.filter)?.includes('"inMailbox":')
    )
    .map((call) => {
      const { accountId, filter, ...others } = call.args;
      const { ids, position, total, type } = call.result;
      const got =
        call.answer === "Email/query"
          ? `ids ${JSON.stringify(ids)} position ${position} total ${total ?? "none"}`
          : `${call.answer} ${JSON.stringify(type)}`;
      return `+${call.at - since}ms ${accountId === want.accountId ? "own" : `Account ${String(accountId)}`} ${JSON.stringify(filter)} ${JSON.stringify(others)} gave ${got}`;
    });
  const server = want.emails.map(
    (email) =>
      `${quoted(email.subject)} ${email.id} in ${Object.keys(email.mailboxIds).join(",")}`
  );
  return `Bulwark's Email/query calls by Mailbox, All mail clicked at +${clicked - since}ms: ${queries.join("; ") || "none"}. The server has ${server.join("; ")}`;
};

/** Lays `settings` over Bulwark's stored settings and reloads the page. */
const storeSettings = async (
  page: BulwarkPage,
  settings: Record<string, unknown>
) => {
  await page.call("evaluate", {
    expression: `(() => {
      const stored = JSON.parse(localStorage.getItem("settings-storage") ?? '{"state":{},"version":7}');
      stored.state = { ...stored.state, ...${JSON.stringify(settings)} };
      localStorage.setItem("settings-storage", JSON.stringify(stored));
    })()`,
  });
  await page.call("reload");
};

/**
 * Switches Bulwark's All mail view on in its stored settings, reloads, and opens the view; when it
 * clicked the view, in ms since the epoch.
 */
const openAllMail = async ({ page }: BulwarkRun): Promise<number> => {
  await storeSettings(page, ALL_MAIL_SETTINGS);
  await page.toInbox();
  await page.call("waitFor", { selector: ALL_MAIL_VIEW, timeout: 30_000 });
  const clicked = Date.now();
  await page.call("click", { selector: ALL_MAIL_VIEW });
  return clicked;
};

/** The unread count on the All mail view's badge (no badge is 0). */
const allMailUnread = async (page: BulwarkPage) => {
  const [badge] = await page.call<{ "data-unread": string | null }[]>(
    "attributes",
    {
      names: ["data-unread"],
      selector: `${ALL_MAIL_VIEW} [data-testid="folder-counts"]`,
    }
  );
  return Number(badge?.["data-unread"] ?? 0);
};

/** Settings (Identities, Shared with me), Empty folder, Bulwark's All mail view. */
const settingsChecks = (run: BulwarkRun): ClientCheck[] => {
  const { context, page, stage } = run;
  return [
    {
      // Settings > Account > Manage Identities > edit (1.16.0 moved Identities onto the Account
      // page): a blank signature is sent as null (components/identity/identity-form.tsx), which
      // Cubby stores as "".
      id: "identity-edit",
      needs: ["connect"],
      run: async () => {
        await page.toSettings("account");
        await page.call("click", {
          selector: 'button:has-text("Manage Identities")',
        });
        const modal = '[aria-labelledby="identity-modal-title"]';
        const since = Date.now();
        await page.call("click", {
          selector: `${modal} button:has(svg.tabler-icon-pencil)`,
        });
        await page.call("fill", {
          selector: "#identity-name",
          value: EDITED_IDENTITY_NAME,
        });
        await page.call("click", {
          selector: `${modal} form button[type="submit"]`,
        });
        const [set] = await poll(async () => {
          const calls = callsSince(await run.wire(), "Identity/set", since);
          return calls.length > 0 ? calls : undefined;
        }, "Bulwark sent no Identity/set");
        await stage.notes.add(
          `Identity/set update: ${JSON.stringify(set?.args.update)}`
        );
        await checkNotRefused(run, "Identity/set", since);
        await checkIdentity(run);
        await page.call("press", { key: "Escape" });
      },
    },
    {
      // The Trash folder's context menu, "Empty folder", confirmed.
      id: "empty-trash",
      needs: ["delete"],
      run: async () => {
        await page.toInbox();
        const since = Date.now();
        await page.call("click", {
          button: "right",
          selector: folder("data-folder-role", "trash"),
        });
        await page.call("click", {
          selector: '[role="menuitem"]:has-text("Empty folder")',
        });
        await page.call("click", {
          selector: '[role="alertdialog"] button:has-text("Empty folder")',
        });
        const { subject } = stage.attachment;
        await poll(
          async () =>
            (await findEmail(context.server, context.fixtures.primary, subject))
              ? undefined
              : true,
          `"${subject}" is still on the server after Empty folder`
        );
        await checkNotRefused(run, "Email/set", since);
      },
    },
    {
      // Bulwark's virtual All mail (Email/query over every Mailbox but Junk, Sent, Archive, Trash
      // and Drafts), switched on as Bulwark's own integration suite does. With no All Mail Mailbox
      // on Cubby, each message is listed once and the unread badge counts each once.
      id: "all-mail-view",
      needs: ["list-messages"],
      run: async () => {
        const since = Date.now();
        const clicked = await openAllMail(run);
        const want = await expectedAllMail(run);
        const listed = await page
          .waitForRows(
            (subjects) =>
              subjects.toSorted().join("\n") ===
              `${want.subjects.join("\n")}FORCED`,
            `All mail does not list exactly ${want.subjects.map(quoted).join(", ")}`
          )
          .catch(async (error: Error) => {
            throw new Error(
              `${error.message}. ${await allMailTrace(run, since, clicked, want)}`
            );
          });
        const ids = listed.map((entry) => entry["data-email-id"]);
        if (new Set(ids).size !== ids.length) {
          throw new Error(`All mail lists a message twice: ${ids.join(", ")}`);
        }
        const shown = await allMailUnread(page);
        if (shown !== want.unread) {
          throw new Error(
            `All mail's unread badge is ${shown}, not ${want.unread}`
          );
        }
        await stage.notes.add(
          `All mail: ${want.subjects.join(" | ")}; unread badge ${shown}`
        );
      },
    },
    {
      // Settings > Account > Shared with me: the Shared Account the primary User holds a member
      // Grant on, and each settings tab Bulwark offers for it.
      id: "shared-with-me",
      needs: ["connect"],
      run: async () => {
        await page.toSettings("account");
        await page.call("click", {
          selector: 'button:has-text("Shared account")',
        });
        const since = Date.now();
        const offered = await page.call<{ "data-testid": string }[]>(
          "attributes",
          { names: ["data-testid"], selector: '[data-testid^="settings-tab-"]' }
        );
        const tabs = offered.map((entry) =>
          entry["data-testid"].replace("settings-tab-", "")
        );
        await stage.notes.add(`Shared with me offers: ${tabs.join(", ")}`);
        for (const tab of tabs) {
          await page.call("click", {
            selector: `[data-testid="settings-tab-${tab}"]`,
          });
          await Bun.sleep(TAB_SETTLE_MS);
        }
        const events = await run.wire();
        const errors = [
          ...callErrors(
            events,
            context.fixtures.sharedAccountId,
            since
          ).toSorted(),
          ...errorToasts(events, since).map((text) => `toast: ${text}`),
        ];
        if (errors.length > 0) {
          throw new Error(
            `the shared Account's settings tabs (${tabs.join(", ")}) got errors: ${errors.join("; ")}`
          );
        }
      },
    },
  ];
};

interface CardSummary {
  name?: { components?: { kind: string; value: string }[] };
  emails?: Record<string, { address: string }>;
}

/** A card's given name and surname, as Bulwark shows its name. */
const cardName = (card: CardSummary) =>
  ["given", "surname"]
    .map(
      (kind) =>
        card.name?.components?.find((part) => part.kind === kind)?.value ?? ""
    )
    .join(" ");

/** A seeded or typed card as JSContact. */
const jsContact = ({
  email,
  given,
  surname,
}: (typeof SEEDED_CARDS)[number]) => ({
  emails: { e0: { address: email } },
  name: {
    components: [
      { kind: "given", value: given },
      { kind: "surname", value: surname },
    ],
  },
});

const contactsCall = (
  { context }: BulwarkRun,
  calls: Parameters<typeof jmap>[2]
) => jmap(context.server, context.fixtures.primary, calls, CONTACTS_USING);

/** The primary Account's default AddressBook. */
const defaultBookId = async (run: BulwarkRun) => {
  const { accountId } = run.context.fixtures.primary;
  const [books] = await contactsCall(run, [
    ["AddressBook/get", { accountId }, "b"],
  ]);
  const list = (books?.[1].list ?? []) as { id: string; isDefault: boolean }[];
  return list.find((book) => book.isDefault)?.id ?? "";
};

/** Creates SEEDED_CARDS in the primary Account's default book, and returns their ids in order. */
const seedCards = async (run: BulwarkRun) => {
  const { accountId } = run.context.fixtures.primary;
  const bookId = await defaultBookId(run);
  const create = Object.fromEntries(
    SEEDED_CARDS.map((card, index) => [
      `c${index}`,
      { ...jsContact(card), addressBookIds: { [bookId]: true } },
    ])
  );
  const [set] = await contactsCall(run, [
    ["ContactCard/set", { accountId, create }, "s"],
  ]);
  const created = (set?.[1].created ?? {}) as Record<string, { id: string }>;
  const ids = SEEDED_CARDS.map((_, index) => created[`c${index}`]?.id);
  if (ids.includes(undefined)) {
    throw new Error(`seeding the cards: ${JSON.stringify(set?.[1])}`);
  }
  return ids as string[];
};

/** Every card in the primary Account's default AddressBook. */
const defaultBookCards = async (run: BulwarkRun) => {
  const { accountId } = run.context.fixtures.primary;
  const filter = { inAddressBook: await defaultBookId(run) };
  const [, cards] = await contactsCall(run, [
    ["ContactCard/query", { accountId, filter }, "q"],
    [
      "ContactCard/get",
      {
        "#ids": { name: "ContactCard/query", path: "/ids", resultOf: "q" },
        accountId,
      },
      "c",
    ],
  ]);
  return (cards?.[1].list ?? []) as CardSummary[];
};

/**
 * Throws, naming each, if a call of one area (its methods `methods` matches) Bulwark made on
 * `accountIds` since `since` got an error, a `refused` /set refused an object, or a toast showed.
 */
const checkNoAreaErrors = async (
  run: BulwarkRun,
  area: {
    name: string;
    methods: RegExp;
    refused: string;
    accountIds: string[];
  },
  since: number
) => {
  const events = await run.wire();
  const errors = [
    ...area.accountIds
      .flatMap((accountId) => callErrors(events, accountId, since))
      .filter((error) => area.methods.test(error)),
    ...refusals(events, area.refused, since).map(
      (type) => `${area.refused}: ${type}`
    ),
    ...errorToasts(events, since).map((text) => `toast: ${text}`),
  ];
  if (errors.length > 0) {
    throw new Error(
      `Bulwark's ${area.name} calls got errors: ${errors.join("; ")}`
    );
  }
};

/** Throws, naming each, if a Contacts call Bulwark made since `since` got an error or a toast showed. */
const checkNoContactsErrors = (run: BulwarkRun, since: number) =>
  checkNoAreaErrors(
    run,
    {
      accountIds: [
        run.context.fixtures.primary.accountId,
        run.context.fixtures.sharedAccountId,
      ],
      methods: /^(?:AddressBook|ContactCard)\//u,
      name: "Contacts",
      refused: "ContactCard/set",
    },
    since
  );

/** The toasts Bulwark showed since `since`, as a note: what the share changes told its User. */
const noteToasts = async (run: BulwarkRun, since: number) => {
  const events = await run.wire();
  const toasts = events
    .filter((event) => event.kind === "toast" && event.at >= since)
    .map((event) => `${String(event.type)}: ${event.text ?? ""}`);
  await run.stage.notes.add(`toasts: ${toasts.join(" | ")}`);
};

/** The ContactCard/query with filter `text` Bulwark sent since `since`, once it has. */
const textQuery = (run: BulwarkRun, text: string, since: number) =>
  poll(
    async () =>
      callsSince(await run.wire(), "ContactCard/query", since).find(
        (call) => (call.args.filter as { text?: string } | null)?.text === text
      ),
    `Bulwark sent no ContactCard/query with text ${quoted(text)}`
  );

/** Presses Ctrl+K until the Pro interface's search palette is open. */
const openSearchPalette = (page: BulwarkPage) =>
  poll(
    async () => {
      const open = (await page.count(SEARCH_INPUT)) > 0;
      if (!open) {
        await page.call("press", { key: "Control+k" });
      }
      return open ? true : undefined;
    },
    "the Pro interface did not open its search palette on Ctrl+K",
    30_000
  );

/** Bulwark's Contacts view: listing cards, creating one, and its server-side search. */
const contactsChecks = (run: BulwarkRun): ClientCheck[] => {
  const { page, stage } = run;
  const names = SEEDED_CARDS.map((card) => `${card.given} ${card.surname}`);
  let searchedId = "";
  return [
    {
      // Cards seeded over JMAP are listed by Bulwark's Contacts view, which syncs them with
      // ContactCard/query and ContactCard/get.
      id: "contacts-list",
      needs: ["connect"],
      run: async () => {
        [searchedId = ""] = await seedCards(run);
        const since = Date.now();
        await page.call("press", { key: "Escape" });
        await page.call("click", {
          selector: `a[href*="/contacts"]${VISIBLE}`,
        });
        await page.call("waitFor", { selector: ADDRESS_BOOK, timeout: 30_000 });
        await poll(
          async () => {
            const shown = await page.call<string>("text", { selector: "body" });
            return names.every((name) => shown.includes(name))
              ? true
              : undefined;
          },
          `the Contacts view does not list ${names.map(quoted).join(", ")}`
        );
        const books = await page.call<
          { "data-book-name": string; "data-account": string }[]
        >("attributes", {
          names: ["data-book-name", "data-account"],
          selector: ADDRESS_BOOK,
        });
        await stage.notes.add(
          `address books: ${books.map((book) => `${book["data-book-name"]} (${book["data-account"]})`).join(" | ")}`
        );
        if (callsSince(await run.wire(), "ContactCard/get", 0).length === 0) {
          throw new Error(
            "the names are listed, but Bulwark sent no ContactCard/get"
          );
        }
        await checkNoContactsErrors(run, since);
      },
    },
    {
      // The sidebar's "+" menu, New Contact: Bulwark sends ContactCard/set with a uid and the
      // default book.
      id: "contacts-create",
      needs: ["contacts-list"],
      run: async () => {
        const since = Date.now();
        await page.call("click", {
          selector: `button:has(svg.tabler-icon-plus)${VISIBLE}`,
        });
        await page.call("click", {
          selector: `button:has-text("New Contact")${VISIBLE}`,
        });
        const { email, given, surname } = CREATED_CARD;
        const fields: [string, string][] = [
          ["First name", given],
          ["Last name", surname],
          ["email@example.com", email],
        ];
        for (const [placeholder, value] of fields) {
          await page.call("fill", {
            selector: `input[placeholder=${quoted(placeholder)}]`,
            value,
          });
        }
        await page.call("click", {
          selector: 'form button[type="submit"]:has-text("Save")',
        });
        const want = `${given} ${surname}`;
        await poll(async () => {
          const cards = await defaultBookCards(run);
          return cards.some(
            (card) =>
              cardName(card) === want &&
              Object.values(card.emails ?? {}).some(
                (entry) => entry.address === email
              )
          )
            ? true
            : undefined;
        }, `the default book has no card "${want}" <${email}>`).catch(
          async (error: unknown) => {
            await checkNoContactsErrors(run, since);
            throw error;
          }
        );
        await checkNoContactsErrors(run, since);
      },
    },
    {
      // Bulwark's one server-side card search is the global search palette (Ctrl+K) of its Pro
      // interface: ContactCard/query with filter {text} and limit 50, chained to ContactCard/get.
      id: "contacts-search",
      needs: ["contacts-list"],
      run: async () => {
        const { name, word: text } = SEARCHED;
        await storeSettings(page, { proInterface: true });
        const since = Date.now();
        await openSearchPalette(page);
        await page.call("fill", { selector: SEARCH_INPUT, value: text });
        await page.call("waitFor", {
          selector: `[role="option"][data-hit-kind="contacts"]:has-text(${quoted(name)})`,
        });
        const query = await textQuery(run, text, since);
        const ids = (query.result.ids ?? []) as string[];
        await stage.notes.add(
          `contact search: ${JSON.stringify(query.args)} found ${ids.length}`
        );
        if (!ids.includes(searchedId)) {
          throw new Error(
            `ContactCard/query {text: ${quoted(text)}} was answered ${query.answer} ${JSON.stringify(query.result)}, without ${quoted(name)}`
          );
        }
        await checkNoContactsErrors(run, since);
      },
    },
  ];
};

/** Bulwark's Address book share presets: every key, as its dialog writes them (ADR 0031). */
const READ_WRITE_PRESET = {
  mayDelete: false,
  mayRead: true,
  mayShare: false,
  mayWrite: true,
};
const READ_PRESET = { ...READ_WRITE_PRESET, mayWrite: false };

/** The secondary User's default book. */
const secondaryBook = async ({ context }: BulwarkRun) => {
  const { secondary } = context.fixtures;
  const [books] = await jmap(
    context.server,
    secondary,
    [["AddressBook/get", { accountId: secondary.accountId }, "b"]],
    CONTACTS_USING
  );
  const list = (books?.[1].list ?? []) as { id: string; isDefault: boolean }[];
  return list.find((book) => book.isDefault)?.id ?? "";
};

/** Throws unless an AddressBook/set answer lists `bookId` as updated, as Bulwark requires. */
const confirmUpdated = (
  result: Record<string, unknown> | undefined,
  bookId: string
): void => {
  if (!Object.hasOwn((result?.updated ?? {}) as object, bookId)) {
    throw new Error(`sharing the book: ${JSON.stringify(result)}`);
  }
};

/** The secondary User shares their default book with the primary one, or changes or ends it. */
const shareSecondaryBook = async (
  run: BulwarkRun,
  rights: Record<string, boolean> | null
) => {
  const { server, fixtures } = run.context;
  const bookId = await secondaryBook(run);
  const update = {
    [bookId]: { [`shareWith/${fixtures.primary.accountId}`]: rights },
  };
  const [set] = await jmap(
    server,
    fixtures.secondary,
    [
      [
        "AddressBook/set",
        { accountId: fixtures.secondary.accountId, update },
        "s",
      ],
    ],
    CONTACTS_USING
  );
  confirmUpdated(set?.[1], bookId);
  return bookId;
};

/** Bulwark's acknowledgement since `since`: a ShareNotification/set that destroyed one. */
const acknowledged = async (run: BulwarkRun, since: number) =>
  callsSince(await run.wire(), "ShareNotification/set", since).find(
    (call) => ((call.result.destroyed ?? []) as string[]).length > 0
  );

/**
 * After a share change the sharing Account's jobs tell the Directory and write the notification;
 * Bulwark fetches it on the push of its type (or, failing that, once reloaded), toasts it and
 * destroys it, its acknowledgement.
 */
const awaitNotice = async (run: BulwarkRun, since: number) => {
  const pushed = await poll(
    () => acknowledged(run, since),
    "no push",
    20_000
  ).catch(() => null);
  if (pushed !== null) {
    await run.stage.notes.add("a ShareNotification came by push");
    return;
  }
  await run.page.call("reload");
  await poll(
    () => acknowledged(run, since),
    "Bulwark did not acknowledge a ShareNotification, by push or after a reload",
    30_000
  );
};

/** The owner narrows a share and then ends it, each change toasted and acknowledged by Bulwark. */
const narrowThenRevoke = async (
  run: BulwarkRun,
  share: (rights: Record<string, boolean> | null) => Promise<unknown>,
  narrowed: Record<string, boolean>
) => {
  const narrowedAt = Date.now();
  await share(narrowed);
  await awaitNotice(run, narrowedAt);
  const revokedAt = Date.now();
  await share(null);
  await awaitNotice(run, revokedAt);
};

/**
 * Waits until the primary User's Session lists the Account and every cached caller of them is
 * past the edge's 60 s cache from `since`.
 */
const sessionLists = async (
  { context }: BulwarkRun,
  accountId: string,
  since: number
) => {
  const { primary } = context.fixtures;
  await poll(
    async () => {
      const response = await context.server.request("/.well-known/jmap", {
        headers: { authorization: `Bearer ${primary.appPassword}` },
      });
      const session = (await response.json()) as {
        accounts?: Record<string, unknown>;
      };
      return Object.hasOwn(session.accounts ?? {}, accountId) &&
        Date.now() > since + 61_000
        ? true
        : undefined;
    },
    "the primary User's Session does not list the shared Account",
    90_000
  );
};

/** Bulwark as a sharee: a book shared with its User, the toasts of the changes, the revocation. */
const sharingChecks = (run: BulwarkRun): ClientCheck[] => [
  {
    // Shared as Bulwark's own dialog writes it, the book shows in Bulwark's Contacts under the
    // owner's Account, whose Mailbox/get is refused per call (it shares no Mailbox), and the
    // notification toasts. The owner narrows the preset and then revokes, each toasted and
    // acknowledged (ADR 0031, docs/jmap-conformance.md SH4, SH6, SH11).
    id: "shared-address-book",
    needs: ["contacts-list"],
    run: async () => {
      const { secondary } = run.context.fixtures;
      const since = Date.now();
      const bookId = await shareSecondaryBook(run, READ_WRITE_PRESET);
      await awaitNotice(run, since);
      // Bulwark reads the Session once, at load, and the edge keeps a caller for 60 s: the shared
      // Account shows in a Session within that, and in Bulwark after a reload.
      await sessionLists(run, secondary.accountId, since);
      await run.page.call("reload");
      const read = await poll(
        async () =>
          callsSince(await run.wire(), "AddressBook/get", since).find(
            (call) =>
              call.args.accountId === secondary.accountId &&
              call.answer === "AddressBook/get"
          ),
        "Bulwark did not read the shared Account's Address books",
        30_000
      );
      const books = (read.result.list ?? []) as { id: string }[];
      if (!books.some((book) => book.id === bookId)) {
        throw new Error(
          `the shared Account's AddressBook/get lists ${JSON.stringify(books)}`
        );
      }
      const mailboxes = callsSince(await run.wire(), "Mailbox/get", since)
        .filter((call) => call.args.accountId === secondary.accountId)
        .map((call) => `${call.answer} ${String(call.result.type ?? "")}`);
      await run.stage.notes.add(
        `shared Account: Mailbox/get answered ${mailboxes.join(", ") || "not asked"}`
      );
      await narrowThenRevoke(
        run,
        (rights) => shareSecondaryBook(run, rights),
        READ_PRESET
      );
      await noteToasts(run, since);
      await checkNoContactsErrors(run, since);
    },
  },
];

const MAIL_SHARE_USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:mail:share",
];

/** Bulwark's Mailbox "read" preset: every MailboxRights key, as its dialog writes them (ADR 0033). */
const MAILBOX_READ_PRESET = {
  mayAddItems: false,
  mayCreateChild: false,
  mayDelete: false,
  mayReadItems: true,
  mayRemoveItems: false,
  mayRename: false,
  maySetKeywords: false,
  maySetSeen: true,
  mayShare: false,
  maySubmit: false,
};

/** The secondary User's folder made for the share; its id. */
const secondaryFolder = async ({ context }: BulwarkRun): Promise<string> => {
  const { secondary } = context.fixtures;
  const [made] = await jmap(
    context.server,
    secondary,
    [
      [
        "Mailbox/set",
        {
          accountId: secondary.accountId,
          create: { f: { name: "Shared folder" } },
        },
        "m",
      ],
    ],
    MAIL_SHARE_USING
  );
  const [, result] = made as unknown as [
    string,
    { created: { f: { id: string } } },
  ];
  return result.created.f.id;
};

/** The secondary User shares `mailboxId` with the primary one as Bulwark's dialog writes it, or ends it. */
const shareSecondaryFolder = async (
  run: BulwarkRun,
  mailboxId: string,
  rights: Record<string, boolean> | null
) => {
  const { server, fixtures } = run.context;
  const update = {
    [mailboxId]: { [`shareWith/${fixtures.primary.accountId}`]: rights },
  };
  const [set] = await jmap(
    server,
    fixtures.secondary,
    [["Mailbox/set", { accountId: fixtures.secondary.accountId, update }, "s"]],
    MAIL_SHARE_USING
  );
  confirmUpdated(set?.[1], mailboxId);
};

/** Bulwark's first Mailbox/get of the secondary User's Account since `since`, as answered. */
const sharedMailboxGet = (run: BulwarkRun, since: number) =>
  poll(
    async () =>
      callsSince(await run.wire(), "Mailbox/get", since).find(
        (call) =>
          call.args.accountId === run.context.fixtures.secondary.accountId &&
          call.answer === "Mailbox/get"
      ),
    "Bulwark did not read the shared Account's Mailboxes",
    30_000
  );

/** Throws unless the get lists the shared folder alone, with the "read" preset as its rights. */
const checkSharedFolder = (
  read: { result: Record<string, unknown> },
  mailboxId: string
): void => {
  const listed = JSON.stringify(read.result.list);
  const want = JSON.stringify([
    { id: mailboxId, myRights: MAILBOX_READ_PRESET },
  ]);
  const got = JSON.stringify(
    (read.result.list as { id: string; myRights: unknown }[]).map((m) => ({
      id: m.id,
      myRights: m.myRights,
    }))
  );
  if (got !== want) {
    throw new Error(`the shared Account's Mailbox/get lists ${listed}`);
  }
};

/**
 * Bulwark as the sharee of a folder (ADR 0033, docs/jmap-conformance.md M10, M11): shared with the
 * "read" preset, the owner's Account lists just that folder in Bulwark's Mailbox/get there, with the
 * preset's rights; the notification toasts, and so does the revocation.
 */
const mailboxSharingCheck = (run: BulwarkRun): ClientCheck => ({
  id: "shared-mailbox",
  needs: ["mailbox-tree"],
  run: async () => {
    const { secondary } = run.context.fixtures;
    const mailboxId = await secondaryFolder(run);
    const since = Date.now();
    await shareSecondaryFolder(run, mailboxId, MAILBOX_READ_PRESET);
    await awaitNotice(run, since);
    await sessionLists(run, secondary.accountId, since);
    await run.page.call("reload");
    checkSharedFolder(await sharedMailboxGet(run, since), mailboxId);
    const revokedAt = Date.now();
    await shareSecondaryFolder(run, mailboxId, null);
    await awaitNotice(run, revokedAt);
    await noteToasts(run, since);
  },
});

const CALENDARS_USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:calendars",
];

/**
 * Bulwark's calendar share presets as its dialog writes them, all eight CalendarRights; its dialog
 * matches a sharee's `shareWith` value against each strictly, every key present (ADR 0031).
 */
const CALENDAR_READ_PRESET = {
  mayDelete: false,
  mayRSVP: false,
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayShare: false,
  mayUpdatePrivate: false,
  mayWriteAll: false,
  mayWriteOwn: false,
};
const CALENDAR_READ_WRITE_PRESET = {
  ...CALENDAR_READ_PRESET,
  mayRSVP: true,
  mayUpdatePrivate: true,
  mayWriteAll: true,
  mayWriteOwn: true,
};
const CALENDAR_MANAGER_PRESET = {
  ...CALENDAR_READ_WRITE_PRESET,
  mayDelete: true,
  mayShare: true,
};

/** Whether a `shareWith` value equals a preset as Bulwark's dialog compares them: every key, strictly. */
const samePreset = (value: unknown, preset: Record<string, boolean>): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.keys(preset).every(
    (key) => (value as Record<string, unknown>)[key] === preset[key]
  );

/** A User's default Calendar. */
const defaultCalendarOf = async (
  { context }: BulwarkRun,
  login: SeededUser
) => {
  const [calendars] = await jmap(
    context.server,
    login,
    [["Calendar/get", { accountId: login.accountId }, "c"]],
    CALENDARS_USING
  );
  const list = (calendars?.[1].list ?? []) as {
    id: string;
    isDefault: boolean;
  }[];
  return list.find((calendar) => calendar.isDefault)?.id ?? "";
};

/** `owner` shares their default Calendar with `sharee` as Bulwark's dialog writes it, or ends it. */
const shareCalendar = async (
  run: BulwarkRun,
  owner: SeededUser,
  sharee: { accountId: string },
  rights: Record<string, boolean> | null
) => {
  const calendarId = await defaultCalendarOf(run, owner);
  const [set] = await jmap(
    run.context.server,
    owner,
    [
      [
        "Calendar/set",
        {
          accountId: owner.accountId,
          update: {
            [calendarId]: { [`shareWith/${sharee.accountId}`]: rights },
          },
        },
        "s",
      ],
    ],
    CALENDARS_USING
  );
  confirmUpdated(set?.[1], calendarId);
  return calendarId;
};

/** The Calendar/get answer Bulwark had of `accountId` since `since`, once it has one listing `id`. */
const calendarsRead = (
  run: BulwarkRun,
  accountId: string,
  calendarId: string,
  since: number
) =>
  poll(
    async () =>
      callsSince(await run.wire(), "Calendar/get", since).find(
        (call) =>
          call.args.accountId === accountId &&
          call.answer === "Calendar/get" &&
          ((call.result.list ?? []) as { id: string }[]).some(
            (calendar) => calendar.id === calendarId
          )
      ),
    `Bulwark did not read Calendar ${calendarId} of ${accountId}`,
    60_000
  );

/** One Calendar as Bulwark's Calendar/get on an Account listed it since `since`. */
const calendarAsRead = async (
  run: BulwarkRun,
  accountId: string,
  calendarId: string,
  since: number
): Promise<Record<string, unknown> | undefined> => {
  const read = await calendarsRead(run, accountId, calendarId, since);
  return ((read.result.list ?? []) as Record<string, unknown>[]).find(
    (calendar) => calendar.id === calendarId
  );
};

/** A sharee's value in a Calendar's `shareWith` as Bulwark read it. */
const shareeValue = (
  calendar: Record<string, unknown> | undefined,
  principalId: string
): unknown =>
  (calendar?.shareWith as Record<string, unknown> | undefined)?.[principalId];

/**
 * Bulwark's Calendar view after a reload: the Calendar shared with its User listed under the
 * owner's Account with the rights given, and its User's own `shareWith` equal to the preset its
 * dialog wrote, on all eight keys.
 */
/** Throws unless Bulwark read `calendar` with `want` as `rights` and, for `principalId`, in `shareWith`. */
const expectRead = (
  calendar: Record<string, unknown> | undefined,
  want: {
    rights: Record<string, boolean>;
    principalId: string;
    preset: Record<string, boolean>;
  },
  problem: string
): void => {
  if (!(
    samePreset(calendar?.myRights, want.rights) &&
    samePreset(shareeValue(calendar, want.principalId), want.preset)
  )) {
    throw new Error(`${problem}: ${JSON.stringify(calendar)}`);
  }
};

const checkCalendarsRead = async (
  run: BulwarkRun,
  calendars: { shared: string; own: string },
  loaded: number
) => {
  const { primary, secondary } = run.context.fixtures;
  const theirs = await calendarAsRead(
    run,
    secondary.accountId,
    calendars.shared,
    loaded
  );
  expectRead(
    theirs,
    {
      preset: CALENDAR_READ_WRITE_PRESET,
      principalId: primary.accountId,
      rights: CALENDAR_READ_WRITE_PRESET,
    },
    "the shared Calendar as Bulwark read it"
  );
  const mine = await calendarAsRead(
    run,
    primary.accountId,
    calendars.own,
    loaded
  );
  expectRead(
    mine,
    {
      preset: CALENDAR_MANAGER_PRESET,
      principalId: secondary.accountId,
      // The owner holds every right, but `mayDelete` on their default Calendar.
      rights: { ...CALENDAR_MANAGER_PRESET, mayDelete: false },
    },
    "Bulwark's share dialog would not match its manager preset"
  );
  const queries = callsSince(await run.wire(), "CalendarEvent/query", loaded)
    .filter((call) => call.args.accountId === secondary.accountId)
    .map((call) => call.answer);
  await run.stage.notes.add(
    `own Calendar shareWith: ${JSON.stringify(mine?.shareWith)}; shared myRights: ${JSON.stringify(theirs?.myRights)}; shared Account's CalendarEvent/query answered ${queries.join(", ")}`
  );
};

/** Opens Bulwark's Calendar view, freshly loaded. */
const openCalendarView = async (run: BulwarkRun) => {
  await run.page.call("reload");
  await run.page.call("press", { key: "Escape" });
  await run.page.call("click", { selector: `a[href*="/calendar"]${VISIBLE}` });
};

/** Back to Bulwark's mail view, where it acknowledges ShareNotifications. */
const openMailView = async (run: BulwarkRun) => {
  await run.page.call("click", {
    selector: `a:has(svg.tabler-icon-mail)${VISIBLE}`,
  });
  await run.page.toInbox();
};

/**
 * Bulwark with Calendars shared both ways (ADR 0031, docs/jmap-conformance.md CAL1, SH4, SH11):
 * the secondary User shares a Calendar with Bulwark's User, which then shows under the owner's
 * Account with the rights given; and Bulwark's User shares their own, whose `shareWith` Bulwark's
 * dialog must match to its preset on all eight keys, the default Calendar's `mayDelete` included.
 */
const calendarSharingCheck = (run: BulwarkRun): ClientCheck => ({
  id: "shared-calendar",
  needs: ["connect"],
  run: async () => {
    const { primary, secondary } = run.context.fixtures;
    const since = Date.now();
    const theirs = (rights: Record<string, boolean> | null) =>
      shareCalendar(run, secondary, primary, rights);
    const mine = (rights: Record<string, boolean> | null) =>
      shareCalendar(run, primary, secondary, rights);
    const shared = await theirs(CALENDAR_READ_WRITE_PRESET);
    await awaitNotice(run, since);
    const own = await mine(CALENDAR_MANAGER_PRESET);
    // Bulwark reads the Session once, at load, and the edge keeps a caller for 60 s.
    await sessionLists(run, secondary.accountId, since);
    const loaded = Date.now();
    await openCalendarView(run);
    await checkCalendarsRead(run, { own, shared }, loaded);
    await mine(null);
    await openMailView(run);
    await narrowThenRevoke(run, theirs, CALENDAR_READ_PRESET);
    await noteToasts(run, since);
    await checkNoAreaErrors(
      run,
      {
        accountIds: [primary.accountId, secondary.accountId],
        methods:
          /^(?:Calendar|CalendarEvent|CalendarEventNotification|ParticipantIdentity)\//u,
        name: "Calendars",
        // Not CalendarEvent/set: Bulwark probes synthetic ids with one, expecting notFound (CAL9).
        refused: "Calendar/set",
      },
      since
    );
  },
});

const ATTENDEE_INPUT =
  'input[placeholder="Add email address or search contacts"]';
const AVAILABILITY_LIST = '[data-testid="participant-availability"]';
/** Bulwark's English labels of an attendee's availability, once it is no longer checking. */
const AVAILABILITY_LABELS = [
  "Available",
  "Busy",
  "Tentative",
  "Not a user on this server",
];

/** The secondary User is busy from a day ago for three days, in their default Calendar. */
const busySecondary = async ({ context }: BulwarkRun) => {
  const { secondary } = context.fixtures;
  const [calendars] = await jmap(
    context.server,
    secondary,
    [["Calendar/get", { accountId: secondary.accountId }, "c"]],
    CALENDARS_USING
  );
  const list = (calendars?.[1].list ?? []) as {
    id: string;
    isDefault: boolean;
  }[];
  const calendarId = list.find((calendar) => calendar.isDefault)?.id ?? "";
  const start = new Date(Date.now() - 86_400_000).toISOString().slice(0, 19);
  await jmap(
    context.server,
    secondary,
    [
      [
        "CalendarEvent/set",
        {
          accountId: secondary.accountId,
          create: {
            busy: {
              calendarIds: { [calendarId]: true },
              duration: "P3D",
              start,
              timeZone: "Etc/UTC",
              title: "Busy for Bulwark",
            },
          },
        },
        "e",
      ],
    ],
    CALENDARS_USING
  );
};

/** The Operator sets `availability.default` (null for its default) through the admin API. */
const setAvailabilityDefault = async (
  { context }: BulwarkRun,
  value: string | null
) => {
  const response = await context.server.request("/admin/settings", {
    body: JSON.stringify({ "availability.default": value }),
    headers: {
      authorization: `Bearer ${context.fixtures.operator.appPassword}`,
      "content-type": "application/json",
    },
    method: "PATCH",
  });
  if (!response.ok) {
    throw new Error(
      `PATCH /admin/settings: HTTP ${response.status} ${await response.text()}`
    );
  }
};

/**
 * Opens Bulwark's new-event dialog, adds the secondary User as an attendee and returns the
 * availability it then shows for them, closing the dialog.
 */
const attendeeAvailability = async (run: BulwarkRun): Promise<string> => {
  const { page } = run;
  await page.call("click", {
    selector: `[data-tour="create-event-button"]${VISIBLE}`,
  });
  await page.call("fill", {
    selector: ATTENDEE_INPUT,
    value: run.context.fixtures.secondary.address,
  });
  await page.call("press", { key: "Enter", selector: ATTENDEE_INPUT });
  const shown = await poll(
    async () => {
      const text = await page
        .call<string>("text", { selector: AVAILABILITY_LIST })
        .catch(() => "");
      return AVAILABILITY_LABELS.find((label) => text.includes(label));
    },
    "Bulwark showed no availability for the attendee",
    20_000
  );
  await page.call("press", { key: "Escape" });
  return shown;
};

/** With the secondary User busy, Bulwark shows "Busy", from a call that asks for no details. */
const checkShownBusy = async (run: BulwarkRun, since: number) => {
  const allowed = await attendeeAvailability(run);
  const asked = callsSince(
    await run.wire(),
    "Principal/getAvailability",
    since
  ).map((call) => call.args);
  const args = JSON.stringify(asked);
  await run.stage.notes.add(`allowed: "${allowed}"; asked ${args}`);
  if (allowed !== "Busy" || asked[0]?.showDetails !== false) {
    throw new Error(
      `expected "Busy" from a call with showDetails false, got "${allowed}" from ${args}`
    );
  }
};

/** With no default right, the call is refused and Bulwark must not show the attendee as free. */
const checkShownRefused = async (run: BulwarkRun, since: number) => {
  // The edge reads the setting at most once a minute in an isolate.
  const refused = await poll(
    async () => {
      const shown = await attendeeAvailability(run);
      return shown === "Busy" ? undefined : shown;
    },
    "Bulwark still showed the attendee as busy",
    90_000
  );
  const answers = callsSince(
    await run.wire(),
    "Principal/getAvailability",
    since
  ).map((call) => `${call.answer} ${String(call.result.type ?? "")}`);
  await run.stage.notes.add(
    `refused: "${refused}"; answers ${answers.join(", ")}`
  );
  if (refused === "Available") {
    throw new Error("a refused call showed the attendee as available");
  }
};

/** Bulwark's attendee availability (JMAP Calendars §2.2): busy when allowed, unknown when not. */
const availabilityChecks = (run: BulwarkRun): ClientCheck[] => [
  {
    // As a User of the same Domain the secondary User's busy time shows "Busy"; once the Operator
    // allows no one by default, the call is `forbidden` and Bulwark shows the attendee as unknown,
    // never as available (docs/jmap-conformance.md FB1, FB2).
    id: "attendee-availability",
    needs: ["connect"],
    run: async () => {
      await busySecondary(run);
      await run.page.call("press", { key: "Escape" });
      await run.page.call("click", {
        selector: `a[href*="/calendar"]${VISIBLE}`,
      });
      const since = Date.now();
      await checkShownBusy(run, since);
      await setAvailabilityDefault(run, "none");
      try {
        await checkShownRefused(run, since);
      } finally {
        await setAvailabilityDefault(run, null);
      }
    },
  },
];

interface Principal {
  id: string;
  email?: string | null;
}

/** What would go wrong in Bulwark's share picker with the Principals it fetched, if anything. */
const principalsProblem = (
  listed: Principal[],
  accountId: string
): string | undefined => {
  if (listed.length === 0) {
    return "Bulwark fetched no Principal";
  }
  if (!listed.some((principal) => principal.id === accountId)) {
    return `no Principal has the mail Account's id ${accountId}, so Bulwark's share picker would list the User`;
  }
  return listed.every((principal) => principal.email)
    ? undefined
    : "a Principal has no email, so Bulwark would hide it";
};

/** Web Push, the directory fetch, and how every request reached Cubby. */
const transportChecks = (run: BulwarkRun): ClientCheck[] => [
  {
    // Bulwark's directory fetch (Principal/query, then Principal/get of its ids, on the mail
    // Account) is answered, and its share picker, which drops the Principal whose id is that
    // Account's, leaves the User out of their own list (ADR 0031, docs/jmap-conformance.md SH2).
    id: "principals",
    needs: ["connect"],
    run: async () => {
      await checkNotRefused(run, "Principal/query", 0);
      await checkNotRefused(run, "Principal/get", 0);
      const listed = callsSince(await run.wire(), "Principal/get", 0).flatMap(
        (call) => (call.result.list ?? []) as Principal[]
      );
      const problem = principalsProblem(
        listed,
        run.context.fixtures.primary.accountId
      );
      if (problem) {
        throw new Error(problem);
      }
    },
  },
  {
    id: "web-push-email-delivery",
    run: () => Promise.resolve(),
    unsupported: WEB_PUSH_UNSUPPORTED,
  },
  {
    // Every request the page sent to Cubby (Session, API, upload, download, EventSource) was a
    // CORS fetch with the mode's Authorization, and none was refused. Cubby refuses
    // Sec-Fetch-Mode navigate and no-cors on the API and upload, and marks downloads
    // Cross-Origin-Resource-Policy: same-origin; a browser client that uses fetch trips neither.
    id: "cors-fetch",
    needs: ["connect"],
    run: async () => {
      const problems = transportProblems(await run.wire(), schemeOf(run));
      if (problems.length > 0) {
        throw new Error(problems.join("; "));
      }
    },
  },
];

/** Every check, in the order they run. */
export const bulwarkChecks = (run: BulwarkRun): ClientCheck[] => [
  ...sessionChecks(run),
  ...readingChecks(run),
  ...actionChecks(run),
  ...composerChecks(run),
  ...settingsChecks(run),
  ...contactsChecks(run),
  ...sharingChecks(run),
  calendarSharingCheck(run),
  mailboxSharingCheck(run),
  ...availabilityChecks(run),
  ...transportChecks(run),
];
