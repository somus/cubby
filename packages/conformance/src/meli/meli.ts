// Interop run through meli (GPL-3.0), a terminal client with a JMAP backend, installed by the
// Operator (Homebrew: `brew install meli`). meli has no IPC and no batch mode (its `tools
// jmap-shell` is unimplemented in 0.8.13), so the harness runs it on a pseudo-terminal and types
// at it: keys and `:` commands, at a typing pace, since meli drops keys that arrive in one burst.
// It checks the outcome through the JMAP API and meli's log, and reads what meli shows on screen.
/* oxlint-disable no-await-in-loop -- one client, driven one keystroke at a time */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  checkMailboxTree,
  checkNoAllMail,
  checkSavedReport,
  checkSentCopies,
  clientEnv,
  clientProcess,
  findClient,
  listsAll,
  listsOnly,
  readText,
  runClientChecks,
  setStage,
} from "../client-checks";
import type { ClientCheck } from "../client-checks";
import {
  deliver,
  findEmail,
  jmap,
  mailboxNames,
  poll,
  waitForMailboxes,
} from "../mail";
import { SENDER } from "../messages";
import type { FixtureMessage } from "../messages";
import type { RunContext, Suite } from "../suite";
import {
  callError,
  listedMailboxes,
  notCreated,
  notCreatedAfter,
  responses,
} from "./wire";

/** The meli release the table was made with; `commit` in the table is its tag's commit. */
const MELI_VERSION = "0.8.13";

const SENT_SUBJECT = "Sent from meli";
const SENT_BODY = "Hello from meli over JMAP.";
const KEY_PACE_MS = 80;
/** meli's JMAP backend looks for changes on this interval; it has no push. */
const POLL_SECONDS = 60;
const LIVE_WAIT_MS = (POLL_SECONDS + 30) * 1000;

/**
 * Why the live message was not listed, from meli's log since the delivery: whether it polled, and
 * in how many Mailboxes the poll's Email/get gave it the message (meli 0.8.13 turns one per
 * Mailbox into a batch of refresh events, which its UI drops).
 */
const liveUpdateMiss = (sinceDelivery: string, subject: string): string => {
  const within = `within ${LIVE_WAIT_MS / 1000} s`;
  if (responses(sinceDelivery, "Email/changes") === 0) {
    return `meli did not poll Email/changes ${within} of the delivery`;
  }
  const [mailboxIds] = listedMailboxes(sinceDelivery, subject);
  return mailboxIds
    ? `meli's poll fetched the new message in ${mailboxIds.length} Mailboxes but did not list it ${within}`
    : `meli polled Email/changes after the delivery but did not fetch the new message ${within}`;
};

let binary = "meli";

/** Finds meli on PATH and warns when it is not the pinned release. */
const prepare: Suite["prepare"] = async () => {
  binary = await findClient("meli", "--version", `meli ${MELI_VERSION}`);
  return path.dirname(binary);
};

/** The column where meli's sidebar ends: the account name's line, up to the listing or pager. */
const sidebarWidth = (lines: string[]) =>
  /^\S+\s+/u.exec(lines[1] ?? "")?.[0].length ?? 0;

/** meli's sidebar: each Mailbox as `<index> <name> [<unread>]`, top to bottom. */
const sidebar = (screen: string): string[] => {
  const lines = screen.split("\n");
  const width = sidebarWidth(lines);
  return lines
    .slice(2, -1)
    .map((line) => (width > 0 ? line.slice(0, width) : line).trim())
    .map((entry) => /^\d+ (?<name>.+?)(?: \d+)?$/u.exec(entry)?.groups?.name)
    .filter((name): name is string => name !== undefined);
};

/** The right-hand pane: the listing or the message view. */
const pane = (screen: string): string[] => {
  const lines = screen.split("\n");
  const width = sidebarWidth(lines);
  return lines.slice(1, -1).map((line) => line.slice(width).trim());
};

/** Listing rows (plain style: an index, the date, the sender, flags and the subject). */
const listRows = (screen: string): string[] =>
  pane(screen).filter(
    (row) => /^\d+ {2}\S/u.test(row) && !row.includes(" results for `")
  );

const searching = (screen: string) =>
  pane(screen).some((line) => line.includes(" results for `"));

const statusLine = (screen: string) => screen.split("\n").at(-1) ?? "";

/** A TOML basic string; for these values TOML's escapes are JSON's. */
const quote = (value: string) => JSON.stringify(value);

const writeConfig = async (context: RunContext, home: string) => {
  const { fixtures, mode, server } = context;
  const configPath = path.join(home, "config", "meli", "config.toml");
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(
    configPath,
    [
      "[accounts.primary]",
      'format = "jmap"',
      'root_mailbox = "INBOX"',
      // meli discovers the Session at <server_url>/.well-known/jmap.
      `server_url = ${quote(server.origin)}`,
      `server_username = ${quote(fixtures.primary.address)}`,
      `server_password = ${quote(fixtures.primary.appPassword)}`,
      `use_token = ${mode === "bearer"}`,
      `identity = ${quote(fixtures.primary.address)}`,
      'display_name = "Primary"',
      'subscribed_mailboxes = ["*"]',
      'send_mail = "server_submission"',
      // Searches go to the server as Email/query instead of a local index.
      'search_backend = "none"',
      'listing.index_style = "plain"',
      "",
      "[notifications]",
      "enable = false",
      "",
      "[pager]",
      // meli's default HTML filter is w3m, which is not assumed installed.
      `html_filter = ${quote("sed -e 's/<[^>]*>//g'")}`,
      "",
      "[log]",
      'maximum_level = "TRACE"',
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  return configPath;
};

const run: Suite["run"] = async (context) => {
  const { server, tls } = context;
  const { primary, secondary } = context.fixtures;
  const stage = await setStage(context, "meli");
  const { attachment, home, html, inbound, live, nonAscii, plain } = stage;
  const logPath = path.join(home, "data", "meli", "meli.log");
  const configPath = await writeConfig(context, home);
  // meli's HTTP client (libcurl with OpenSSL) reads the CA bundle from here, on macOS too.
  const env = await clientEnv(home, { SSL_CERT_FILE: tls.caPath });
  const meliLog = async () => (await readText(logPath)) ?? "";
  /** meli's log from `offset` on. */
  const logSince = async (offset: number) => {
    const text = await meliLog();
    return text.slice(offset);
  };

  const client = clientProcess(context, "meli");
  const { waitFor } = client;
  const type = async (keys: string) => {
    for (const key of keys) {
      client.current().write(key);
      await Bun.sleep(KEY_PACE_MS);
    }
  };
  /**
   * Types a `:` command, checks meli's command line shows it exactly (meli drops keys under load;
   * a garbled command is cleared with Esc and typed again), presses Enter, and waits until meli is
   * back in NORMAL mode.
   */
  const command = async (text: string) => {
    const typed = (current: string) =>
      current.split("\n").some((line) => line.trim() === text);
    for (let attempt = 1; ; attempt += 1) {
      await type(`:${text}`);
      try {
        await waitFor(
          typed,
          `:${text.split(" ")[0]} on meli's command line`,
          3000
        );
        break;
      } catch (error) {
        client.current().write("\u001B");
        await Bun.sleep(500);
        if (attempt === 3) {
          throw error;
        }
      }
    }
    client.current().write("\r");
    await waitFor(
      (current) => statusLine(current).startsWith("NORMAL"),
      `meli did not run :${text.split(" ")[0]}`
    );
    await Bun.sleep(1000);
  };
  /** Answers a yes/no dialog with yes (the first option). */
  const confirm = async (prompt: string) => {
    await waitFor(
      (current) => current.includes(prompt),
      `the "${prompt}" dialog`
    );
    await type("k");
    client.current().write("\r");
    await Bun.sleep(1000);
  };
  /** Leaves search results (Esc) for the whole listing. */
  const leaveSearch = async () => {
    client.current().write("\u001B");
    await waitFor(
      (current) => !searching(current),
      "the listing after leaving the search"
    );
    await Bun.sleep(500);
  };
  /**
   * Runs `action` with the listing narrowed to `message` alone, by a server-side subject search,
   * so the cursor is on it without moving: meli drops keys under load, and a dropped `j` would
   * act on the wrong message.
   */
  const withMessage = async (
    message: FixtureMessage,
    action: () => Promise<void>
  ) => {
    await command(`search subject:${message.subjectWord}`);
    await waitFor(
      (current) => listsOnly(listRows(current), message.subject),
      `only "${message.subject}" after search subject:${message.subjectWord}`
    );
    try {
      await action();
    } finally {
      await leaveSearch();
    }
  };
  /** Opens the message, runs `inside` on the screen as shown, and goes back to the listing. */
  const view = (
    message: FixtureMessage,
    inside: (shown: string) => Promise<void> | void
  ) =>
    withMessage(message, async () => {
      client.current().write("\r");
      try {
        await waitFor(
          (current) =>
            pane(current).some((line) => line.includes(message.subject)) &&
            pane(current).some((line) => line.startsWith("Subject:")),
          `"${message.subject}" opened`
        );
        await Bun.sleep(1500);
        await inside(pane(client.current().screen()).join("\n"));
      } finally {
        await type("i");
        await waitFor(
          (current) => listRows(current).length === 1,
          "the search result after leaving the message"
        );
      }
    });
  const read = (message: FixtureMessage) =>
    view(message, (shown) => {
      if (!shown.includes(message.bodyText)) {
        throw new Error(`"${message.subject}" was shown without its body text`);
      }
    });
  const keywords = async (subject: string) => {
    const email = await findEmail(server, primary, subject);
    return email?.keywords ?? {};
  };
  const submissions = async () => {
    const [get] = await jmap(server, primary, [
      ["EmailSubmission/get", { accountId: primary.accountId }, "s"],
    ]);
    return (get?.[1].list as unknown[] | undefined)?.length ? true : undefined;
  };
  /** Why no EmailSubmission was made: meli's refused creates, and where its message is. */
  const sendMiss = async (error: unknown, sent: string) => {
    const refused = notCreated(sent, "EmailSubmission/set");
    const draft = await findEmail(server, primary, SENT_SUBJECT);
    const where = draft
      ? await mailboxNames(server, primary, draft.mailboxIds)
      : ["nowhere"];
    return [
      error instanceof Error ? error.message : String(error),
      ...(refused.length > 0
        ? [`meli's EmailSubmission/set was refused: ${refused.join(", ")}`]
        : []),
      `the message is in ${where.join(" + ")}`,
    ].join("; ");
  };
  const hasMailbox = async (name: string) => {
    const [get] = await jmap(server, primary, [
      ["Mailbox/get", { accountId: primary.accountId }, "m"],
    ]);
    const list = (get?.[1].list ?? []) as { name: string }[];
    return list.some((box) => box.name === name);
  };

  const checks: ClientCheck[] = [
    {
      // Session discovery the way meli does it: <server_url>/.well-known/jmap.
      id: "connect",
      run: async () => {
        client.start({
          command: [binary, "-c", configPath],
          cwd: home,
          env,
          transcriptPath: path.join(home, "terminal.log"),
        });
        await waitFor(
          (current) => statusLine(current).includes("Mailbox: Inbox"),
          "meli's Inbox after connecting"
        );
        const text = await meliLog();
        if (!text.includes("GET /.well-known/jmap ")) {
          throw new Error("meli did not ask for /.well-known/jmap");
        }
        if (/could not connect|rejected your authentication/iu.test(text)) {
          throw new Error("meli logged a connection error");
        }
      },
    },
    {
      id: "mailbox-tree",
      needs: ["connect"],
      run: async () => {
        await checkMailboxTree({ client, stage }, sidebar, "sidebar");
      },
    },
    {
      // Before any change to a Mailbox's counts (see create-mailbox-after-changes).
      id: "create-mailbox",
      needs: ["mailbox-tree"],
      run: async () => {
        await command("create-mailbox primary Projects");
        await confirm("Are you sure?");
        await waitFor(
          (current) => sidebar(current).includes("Projects"),
          "the new Projects Mailbox in the sidebar"
        );
      },
    },
    {
      id: "list-messages",
      needs: ["mailbox-tree"],
      run: async () => {
        await waitFor(
          (current) =>
            listsAll(
              listRows(current),
              inbound.map((message) => message.subject)
            ),
          "every delivered subject in the Inbox listing"
        );
      },
    },
    {
      id: "read-plain",
      needs: ["list-messages"],
      run: () => read(plain),
    },
    {
      // meli renders text/html through its pager.html_filter (here a tag stripper).
      id: "read-html",
      needs: ["list-messages"],
      run: () => read(html),
    },
    {
      id: "read-attachment",
      needs: ["list-messages"],
      run: async () => {
        const saved = path.join(home, "saved");
        await mkdir(saved, { recursive: true });
        await view(attachment, async (shown) => {
          if (!shown.includes('"report.txt"')) {
            throw new Error("the message view does not list report.txt");
          }
          if (!shown.includes(attachment.bodyText)) {
            throw new Error(
              `"${attachment.subject}" was shown without its body text`
            );
          }
          await command(`save-attachment 1 ${saved}/`);
        });
        await checkSavedReport(saved, "meli");
      },
    },
    {
      id: "read-non-ascii",
      needs: ["list-messages"],
      run: () => read(nonAscii),
    },
    {
      // With search_backend = "none", meli sends each search to the server as Email/query.
      id: "search",
      needs: ["list-messages"],
      run: async () => {
        await command("search subject:Grüße");
        await waitFor(
          (current) => listsOnly(listRows(current), nonAscii.subject),
          "only the non-ASCII subject after search subject:Grüße"
        );
        await leaveSearch();
        await command(`search ${plain.bodyWord}`);
        await waitFor(
          (current) => listsOnly(listRows(current), plain.subject),
          `only "${plain.subject}" after search ${plain.bodyWord}`
        );
        await leaveSearch();
        await waitFor(
          (current) => listRows(current).length === inbound.length,
          "the whole Inbox listing after leaving the search"
        );
      },
    },
    {
      id: "flag-and-read",
      needs: ["list-messages"],
      run: async () => {
        await withMessage(plain, async () => {
          await command("set unseen");
          await poll(async () => {
            const current = await keywords(plain.subject);
            return current.$seen ? undefined : true;
          }, `"${plain.subject}" still has $seen after set unseen`);
          await command("set seen");
          await command("flag set flagged");
          await poll(async () => {
            const current = await keywords(plain.subject);
            return current.$seen && current.$flagged ? true : undefined;
          }, `"${plain.subject}" does not have $flagged and $seen`);
        });
      },
    },
    {
      id: "move",
      needs: ["list-messages", "create-mailbox"],
      run: async () => {
        await withMessage(plain, async () => {
          await command("moveto Projects");
          await waitForMailboxes(server, primary, plain.subject, ["Projects"]);
        });
      },
    },
    {
      // meli has no archive command; moving to the Archive Mailbox is how its users archive.
      id: "archive",
      needs: ["list-messages"],
      run: async () => {
        await withMessage(html, async () => {
          await command("moveto Archive");
          await waitForMailboxes(server, primary, html.subject, ["Archive"]);
        });
      },
    },
    {
      // The listing's send_to_trash shortcut (D).
      id: "delete",
      needs: ["list-messages"],
      run: async () => {
        await withMessage(attachment, async () => {
          await type("D");
          await waitForMailboxes(server, primary, attachment.subject, [
            "Trash",
          ]);
        });
      },
    },
    {
      // Cubby keeps no All Mail Mailbox (ADR 0011, docs/adr/0011-no-stored-all-mail-mailbox.md).
      id: "no-all-mail",
      needs: ["mailbox-tree"],
      run: async () => {
        await checkNoAllMail(
          context,
          stage,
          sidebar(client.current().screen())
        );
      },
    },
    {
      // No refresh is asked for: meli must find the message on its own.
      id: "live-update",
      needs: ["list-messages"],
      run: async () => {
        const { length: before } = await meliLog();
        await deliver(server, { from: SENDER, to: primary.address }, live.raw);
        await waitFor(
          (current) => listsAll(listRows(current), [live.subject]),
          "the message delivered while meli runs, without a refresh",
          LIVE_WAIT_MS
        ).catch(async (error: unknown) => {
          throw new Error(
            liveUpdateMiss(await logSince(before), live.subject),
            { cause: error }
          );
        });
      },
    },
    {
      // RFC 8620 §7.3 push: whether meli listens on the Session's eventSourceUrl.
      id: "live-update-eventsource",
      needs: ["connect"],
      run: async () => {
        const text = await meliLog();
        if (!text.includes("GET /jmap/eventsource")) {
          throw new Error(
            "meli never requested the Session's eventSourceUrl; it polls Email/changes instead"
          );
        }
      },
    },
    {
      id: "send",
      needs: ["connect"],
      run: async () => {
        const query = new URLSearchParams({
          body: SENT_BODY,
          subject: SENT_SUBJECT,
        })
          .toString()
          .replaceAll("+", "%20");
        await command(`mailto mailto:${secondary.address}?${query}`);
        await waitFor(
          (current) => current.includes("COMPOSING MESSAGE"),
          "meli's composer"
        );
        const { length: before } = await meliLog();
        await type("s");
        await confirm("send mail?");
        await poll(submissions, "no EmailSubmission was created").catch(
          async (error: unknown) => {
            throw new Error(await sendMiss(error, await logSince(before)));
          }
        );
        await checkSentCopies(context, stage, SENT_SUBJECT);
        // meli then saves its own copy of the message in Sent, with Email/import.
        const refused = await poll(
          async () =>
            notCreatedAfter(
              await logSince(before),
              "EmailSubmission/set",
              "Email/import"
            ),
          "meli did not save its copy of the message",
          10_000
        ).catch(() => []);
        if (refused.length > 0) {
          throw new Error(
            `meli's Email/import of its own Sent copy was refused: ${refused.join(", ")}`
          );
        }
      },
    },
    {
      // meli sends Mailbox/set with the Mailbox state it read at startup and never refreshes
      // it, while every change to a Mailbox's counts (a read, a move) changes that state. Last:
      // meli 0.8.13 panics when the create is refused, so no check can follow it.
      id: "create-mailbox-after-changes",
      needs: ["create-mailbox", "flag-and-read"],
      run: async () => {
        await command("create-mailbox primary Later");
        await confirm("Are you sure?");
        const created = await poll(
          async () => ((await hasMailbox("Later")) ? true : undefined),
          "no Later Mailbox",
          10_000
        ).catch(() => false);
        const error = callError(await meliLog(), "Mailbox/set", "Later");
        if (!created) {
          throw new Error(
            `meli's create-mailbox did not create Later${error ? `: its Mailbox/set was answered ${error}` : ""}`
          );
        }
      },
    },
  ];

  return runClientChecks(context, stage, { checks, client, logPath });
};

export const meli: Suite = {
  name: "meli",
  needsEdge: true,
  needsRelay: false,
  prepare,
  run,
  stagingUnsupported:
    "its messages are delivered through wrangler dev's /cdn-cgi/local/email and its send check reads what Miniflare's send_email stub wrote; a deployed Worker has neither",
  tablePath: path.resolve(import.meta.dir, "../../expected/meli.json"),
};
