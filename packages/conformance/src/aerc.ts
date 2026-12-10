// Interop run through aerc (MIT), the terminal client Tier 4 scripts, installed by the
// Operator (Homebrew: `brew install aerc`). The harness runs it on a pseudo-terminal against the
// seeded server with a config of its own, drives it with aerc commands over its IPC socket (what
// `aerc :<command>` does from a shell), and checks the outcome through the JMAP API, aerc's debug
// log, what aerc hands its viewer filter, and lightly what it draws.
/* oxlint-disable no-await-in-loop -- one client, driven one command at a time */
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkListedOnce,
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
} from "./client-checks";
import type { ClientCheck } from "./client-checks";
import { deliver, findEmail, poll, waitForMailboxes } from "./mail";
import { SENDER } from "./messages";
import type { FixtureMessage } from "./messages";
import type { RunContext, Suite } from "./suite";
import { buildTrustAnchor, trustEnv } from "./trust-anchor";

/** The aerc release the table was made with; `commit` in the table is its tag's commit. */
const AERC_VERSION = "0.22.0";

const SENT_SUBJECT = "Sent from aerc";
const SENT_BODY = "Hello from aerc over JMAP.";

let binary = "aerc";
let trustLibrary: string | undefined;

/** Finds aerc on PATH, warns when it is not the pinned release, and builds the macOS trust shim. */
const prepare: Suite["prepare"] = async () => {
  binary = await findClient("aerc", "-v", `aerc ${AERC_VERSION}`);
  trustLibrary =
    process.platform === "darwin" ? await buildTrustAnchor() : undefined;
  return path.dirname(binary);
};

/** The first line `socket` sends back. */
const readLine = async (socket: AsyncIterable<unknown>): Promise<string> => {
  let buffer = "";
  for await (const chunk of socket) {
    buffer += String(chunk);
    if (buffer.includes("\n")) {
      break;
    }
  }
  return buffer.split("\n", 1)[0] ?? "";
};

/** The error in aerc's IPC answer (empty on success), if any; no answer at all is one. */
const ipcError = (line: string): string | undefined => {
  if (line === "") {
    return "no answer on the IPC socket";
  }
  return (JSON.parse(line) as { error?: string }).error || undefined;
};

/**
 * Sends one command to the running aerc over its IPC socket; throws on the error aerc returns.
 * aerc answers once the command has run, which for most commands is once it has handed the work to
 * its backend, not once the backend is done (see `command` in `run`).
 */
const ipc = async (socketPath: string, args: string[]): Promise<void> => {
  const socket = createConnection(socketPath);
  socket.setEncoding("utf-8");
  await once(socket, "connect");
  socket.write(`${JSON.stringify({ arguments: args })}\n`);
  const error = ipcError(await readLine(socket));
  socket.destroy();
  if (error !== undefined) {
    throw new Error(`aerc ${args.join(" ")}: ${error}`);
  }
};

/**
 * The numbers of the backend requests aerc has started (`>N>`) and not finished (`<N<`) in its
 * debug log: every JMAP call, download and upload logs both.
 */
const openRequests = (text: string): string[] => {
  const finished = new Set(
    [...text.matchAll(/\] <(?<n>\d+)< /gu)].map((match) => match.groups?.n)
  );
  return [...text.matchAll(/\] >(?<n>\d+)> /gu)]
    .map((match) => match.groups?.n ?? "")
    .filter((n) => !finished.has(n));
};

/**
 * Whether aerc is done with what a command started: every backend request it logged is finished
 * and its log is as it was at the last look.
 */
const settled = (previous: string, text: string): boolean =>
  text.length === previous.length && openRequests(text).length === 0;

/** What aerc is still doing, for a command that did not settle. */
const stillBusy = (text: string): string => {
  const open = openRequests(text);
  return open.length > 0
    ? `requests ${open.join(", ")} still open`
    : "its log still growing";
};

/** The folder names in aerc's sidebar, top to bottom, without their unread counts. */
const sidebar = (screen: string): string[] =>
  screen
    .split("\n")
    .slice(1, -1)
    .map((line) => (line.split("│")[0] ?? "").replace(/\s+\d+$/u, "").trim())
    .filter((name) => name !== "");

/** The sidebar's folders, without the account's name above them. */
const folderNames = (screen: string): string[] =>
  sidebar(screen).filter((name) => name !== "primary");

/** The message list's rows, top to bottom (the text right of the sidebar). */
const listRows = (screen: string): string[] =>
  screen
    .split("\n")
    .slice(1, -1)
    .map((line) => line.split("│").slice(1).join("│").trim())
    .filter((row) => row !== "" && row !== "(no messages)");

/** The aerc config for one run: aerc.conf, accounts.conf (0600) and an empty binds.conf. */
const writeConfig = async (
  context: RunContext,
  home: string,
  useLabels: boolean
) => {
  const { fixtures, mode, server } = context;
  const configDir = path.join(home, "config", "aerc");
  const captureDir = path.join(home, "viewer");
  await mkdir(configDir, { recursive: true });
  await mkdir(captureDir, { recursive: true });
  const filter = path.join(home, "viewer-capture.sh");
  // Records each part aerc hands its viewer (decoded to UTF-8), then passes it on to the pager.
  // It also records the trust shim's variables, which aerc's children must not inherit (see
  // trust-anchor.c). /bin/sh is a SIP binary, so dyld strips DYLD_* from it either way; the anchor
  // variable, which the shim unsets with it, is the witness.
  await writeFile(
    filter,
    [
      "#!/bin/sh",
      `out="${captureDir}/$$"`,
      `{ printf 'type: %s\\nsubject: %s\\ntrust: %s\\n\\n' "$AERC_MIME_TYPE" "$AERC_SUBJECT" "\${DYLD_INSERT_LIBRARIES:-}\${CUBBY_TRUST_ANCHOR_DER:-}"; cat; } > "$out.part"`,
      `mv "$out.part" "$out.txt"`,
      `sed '1,4d' "$out.txt"`,
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
  await writeFile(
    path.join(configDir, "aerc.conf"),
    [
      "[general]",
      `log-file = ${path.join(home, "aerc.log")}`,
      "log-level = debug",
      "[ui]",
      "mouse-enabled = false",
      "dirlist-delay = 0s",
      "[compose]",
      "empty-subject-warning = false",
      "[filters]",
      `text/* = ${filter}`,
      "",
    ].join("\n")
  );
  // The full Session URL, as aerc needs it: it does no discovery of its own.
  const password = encodeURIComponent(fixtures.primary.appPassword);
  const source =
    mode === "basic"
      ? `jmap://${encodeURIComponent(fixtures.primary.address)}:${password}@${server.canonicalHost}/.well-known/jmap`
      : `jmap+oauthbearer://:${password}@${server.canonicalHost}/.well-known/jmap`;
  const accounts = path.join(configDir, "accounts.conf");
  await writeFile(
    accounts,
    [
      "[primary]",
      `source = ${source}`,
      "outgoing = jmap://",
      `from = Primary <${fixtures.primary.address}>`,
      "default = Inbox",
      `use-labels = ${useLabels}`,
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  await chmod(accounts, 0o600);
  await writeFile(path.join(configDir, "binds.conf"), "");
  return { captureDir, configDir };
};

/** One part aerc handed its viewer filter. */
interface Capture {
  file: string;
  type: string;
  subject: string;
  /** The trust shim's variables as the filter saw them; empty when aerc's children are clean. */
  trust: string;
  body: string;
}

const readCaptures = async (captureDir: string): Promise<Capture[]> => {
  const names = await readdir(captureDir);
  const files = names.filter((name) => name.endsWith(".txt"));
  return Promise.all(
    files.map(async (file) => {
      const text = await readFile(path.join(captureDir, file), "utf-8");
      const [head = "", ...rest] = text.split("\n\n");
      const field = (key: string) =>
        head
          .split("\n")
          .find((line) => line.startsWith(`${key}: `))
          ?.slice(key.length + 2) ?? "";
      return {
        body: rest.join("\n\n"),
        file,
        subject: field("subject"),
        trust: field("trust"),
        type: field("type"),
      };
    })
  );
};

const plainText = (html: string) =>
  html
    .replaceAll(/<[^>]*>/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

/** Throws when aerc's viewer filter inherited the trust shim's environment. */
const checkClean = (capture: Capture) => {
  if (capture.trust !== "") {
    throw new Error(
      `aerc's viewer filter inherited the trust shim's environment: ${capture.trust}`
    );
  }
};

/** Throws unless aerc showed `message` as `type`, with its body text (HTML read as text). */
const checkShown = (
  capture: Capture,
  message: FixtureMessage,
  type: string
) => {
  if (capture.type !== type) {
    throw new Error(
      `"${message.subject}" was shown as ${capture.type}, not ${type}`
    );
  }
  const shown = type === "text/html" ? plainText(capture.body) : capture.body;
  if (!shown.includes(message.bodyText)) {
    throw new Error(`"${message.subject}" was shown without its body text`);
  }
};

const run: Suite["run"] = async (context) => {
  const { server, tls } = context;
  const { primary, secondary } = context.fixtures;
  const stage = await setStage(context, "aerc");
  const { attachment, home, html, inbound, live, nonAscii, notes, plain } =
    stage;
  // aerc's IPC socket lives outside the run directory: a fresh Boat sandbox replaces every socket
  // file under $HOME with a dead one about 18 s into its first `boat exec`, so a socket in the
  // repository stops answering mid-run (measured 2026-12-10; /tmp is left alone).
  const runtimeDir = await mkdtemp(path.join(tmpdir(), "cubby-aerc-"));
  const logPath = path.join(home, "aerc.log");
  const socketPath = path.join(runtimeDir, "aerc.sock");
  const env = await clientEnv(home, {
    XDG_RUNTIME_DIR: runtimeDir,
    ...(await trustEnv(tls, trustLibrary)),
  });

  const client = clientProcess(context, "aerc");
  const { waitFor } = client;
  let config = await writeConfig(context, home, false);
  const start = async () => {
    // A socket left by an aerc that was killed must not pass for the new one's.
    await rm(socketPath, { force: true });
    client.start({
      command: [
        binary,
        "-C",
        path.join(config.configDir, "aerc.conf"),
        "-A",
        path.join(config.configDir, "accounts.conf"),
        "-B",
        path.join(config.configDir, "binds.conf"),
      ],
      cwd: home,
      env,
      transcriptPath: path.join(home, "terminal.log"),
    });
    await poll(
      () => Promise.resolve(existsSync(socketPath) ? true : undefined),
      "aerc did not open its IPC socket"
    );
  };
  const aercLog = async () => (await readText(logPath)) ?? "";
  /**
   * Runs one aerc command, then waits until every backend request aerc has started is finished and
   * its log has been quiet for 800 ms (aerc starts the requests after it answers), so the next
   * command cannot cancel them. A command still busy after 15 s fails the check.
   */
  const command = async (...args: string[]) => {
    await ipc(socketPath, args);
    const deadline = Date.now() + 15_000;
    let previous = "";
    let text = await aercLog();
    while (!settled(previous, text)) {
      if (Date.now() > deadline) {
        throw new Error(
          `aerc ${args.join(" ")}: ${stillBusy(text)} after 15 s`
        );
      }
      await Bun.sleep(800);
      previous = text;
      text = await aercLog();
    }
  };
  /** Selects the row showing `subject` in the open folder (`:select` takes the row index). */
  const selectRow = async (subject: string) => {
    const text = await waitFor(
      (current) => listsAll(listRows(current), [subject]),
      `"${subject}" in the message list`
    );
    const index = listRows(text).findIndex((row) => row.includes(subject));
    await command(":select", String(index));
  };
  const inInbox = async (subject: string) => {
    await command(":cf", "Inbox");
    await selectRow(subject);
  };

  /** Opens the message in the viewer and returns the part aerc handed its filter. */
  const view = async (message: FixtureMessage): Promise<Capture> => {
    const before = await readCaptures(config.captureDir);
    const seen = new Set(before.map((item) => item.file));
    await inInbox(message.subject);
    await command(":view");
    return poll(async () => {
      const captures = await readCaptures(config.captureDir);
      return captures.find(
        (item) => !seen.has(item.file) && item.subject === message.subject
      );
    }, `aerc did not hand "${message.subject}" to its viewer`);
  };
  const read = async (message: FixtureMessage, type: string) => {
    const capture = await view(message);
    await command(":close");
    checkClean(capture);
    checkShown(capture, message, type);
  };

  const checks: ClientCheck[] = [
    {
      // Session discovery the way aerc does it: the full Session URL from the config.
      id: "connect",
      run: async () => {
        await start();
        await poll(async () => {
          const text = await aercLog();
          return text.includes("[primary] connected.") &&
            text.includes("<1< done")
            ? true
            : undefined;
        }, "aerc did not connect and list the Mailboxes");
        if (
          /jmap listen|unauthorized|ERROR .*\[primary\]/iu.test(await aercLog())
        ) {
          throw new Error("aerc logged an error while connecting");
        }
      },
    },
    {
      id: "mailbox-tree",
      needs: ["connect"],
      run: async () => {
        await checkMailboxTree(
          { client, stage },
          folderNames,
          "sidebar (use-labels = false)"
        );
      },
    },
    {
      id: "list-messages",
      needs: ["mailbox-tree"],
      run: async () => {
        await command(":cf", "Inbox");
        await waitFor(
          (current) =>
            listsAll(
              listRows(current),
              inbound.map((message) => message.subject)
            ),
          "every delivered subject in the Inbox list"
        );
      },
    },
    {
      id: "read-plain",
      needs: ["list-messages"],
      run: () => read(plain, "text/plain"),
    },
    {
      id: "read-html",
      needs: ["list-messages"],
      run: () => read(html, "text/html"),
    },
    {
      id: "read-attachment",
      needs: ["list-messages"],
      run: async () => {
        const capture = await view(attachment);
        const saved = path.join(home, "saved");
        await mkdir(saved, { recursive: true });
        try {
          if (!capture.body.includes(attachment.bodyText)) {
            throw new Error(
              `"${attachment.subject}" was shown without its body text`
            );
          }
          await waitFor(
            (current) => current.includes("report.txt"),
            "the attachment report.txt in the viewer's part list"
          );
          await command(":save", "-a", "-f", `${saved}/`);
        } finally {
          await command(":close");
        }
        await checkSavedReport(saved, "aerc");
      },
    },
    {
      id: "read-non-ascii",
      needs: ["list-messages"],
      run: () => read(nonAscii, "text/plain"),
    },
    {
      // Server-side search: aerc turns :filter into Email/query in the open folder.
      id: "search",
      needs: ["list-messages"],
      run: async () => {
        await command(":cf", "Inbox");
        await command(":filter", "Grüße");
        await waitFor(
          (current) => listsOnly(listRows(current), nonAscii.subject),
          "only the non-ASCII subject after :filter Grüße"
        );
        await command(":clear");
        await command(":filter", "-b", plain.bodyWord);
        await waitFor(
          (current) => listsOnly(listRows(current), plain.subject),
          `only "${plain.subject}" after :filter -b ${plain.bodyWord}`
        );
        await command(":clear");
        await waitFor(
          (current) => listRows(current).length === inbound.length,
          "the whole Inbox list after :clear"
        );
      },
    },
    {
      id: "flag-and-read",
      needs: ["list-messages"],
      run: async () => {
        await inInbox(plain.subject);
        await command(":read");
        await command(":flag");
        await poll(async () => {
          const email = await findEmail(server, primary, plain.subject);
          return email?.keywords.$flagged && email.keywords.$seen
            ? true
            : undefined;
        }, `"${plain.subject}" does not have $flagged and $seen`);
        await command(":unread");
        await poll(async () => {
          const email = await findEmail(server, primary, plain.subject);
          return email && !email.keywords.$seen ? true : undefined;
        }, `"${plain.subject}" still has $seen after :unread`);
      },
    },
    {
      // EventSource push: the message must appear with no command sent to aerc.
      id: "live-update",
      needs: ["list-messages"],
      run: async () => {
        await command(":cf", "Inbox");
        const { length: before } = await aercLog();
        await deliver(server, { from: SENDER, to: primary.address }, live.raw);
        await waitFor(
          (current) => listsAll(listRows(current), [live.subject]),
          "the message delivered while aerc runs, without a refresh",
          30_000
        );
        const after = await aercLog();
        if (!after.slice(before).includes("state change")) {
          throw new Error(
            "aerc showed the message without an EventSource state change"
          );
        }
      },
    },
    {
      id: "move",
      needs: ["list-messages"],
      run: async () => {
        await command(":mkdir", "Projects");
        await waitFor(
          (current) => sidebar(current).includes("Projects"),
          "the new Projects folder in the sidebar"
        );
        await inInbox(plain.subject);
        await command(":move", "Projects");
        await waitForMailboxes(server, primary, plain.subject, ["Projects"]);
      },
    },
    {
      id: "archive",
      needs: ["list-messages"],
      run: async () => {
        await inInbox(html.subject);
        await command(":archive", "flat");
        await waitForMailboxes(server, primary, html.subject, ["Archive"]);
      },
    },
    {
      id: "delete",
      needs: ["list-messages"],
      run: async () => {
        await inInbox(attachment.subject);
        await command(":delete");
        await waitForMailboxes(server, primary, attachment.subject, ["Trash"]);
      },
    },
    {
      // Cubby keeps no All Mail Mailbox (ADR 0011, docs/adr/0011-no-stored-all-mail-mailbox.md).
      id: "no-all-mail",
      needs: ["mailbox-tree"],
      run: async () => {
        await command(":cf", "Inbox");
        const text = await waitFor(
          (current) => folderNames(current).includes("Inbox"),
          "the sidebar with use-labels = false"
        );
        await checkNoAllMail(context, stage, folderNames(text));
      },
    },
    {
      id: "send",
      needs: ["connect"],
      run: async () => {
        await command(
          ":compose",
          "-H",
          `To: ${secondary.address}`,
          "-H",
          `Subject: ${SENT_SUBJECT}`,
          "-s",
          SENT_BODY
        );
        await waitFor(
          (current) => current.includes(SENT_SUBJECT),
          "the composer's review screen"
        );
        await command(":send");
        await checkSentCopies(context, stage, SENT_SUBJECT);
      },
    },
    {
      // aerc's label mode (use-labels = true) puts its own virtual "All mail" folder in place of
      // Archive: an Email/query for everything outside Trash and Junk.
      id: "mailbox-tree-labels",
      needs: ["connect"],
      run: async () => {
        await client.stop();
        config = await writeConfig(context, home, true);
        await start();
        const text = await waitFor(
          (current) =>
            sidebar(current).includes("Inbox") &&
            sidebar(current).includes("All mail"),
          "the sidebar with use-labels = true, with aerc's All mail"
        );
        const folders = folderNames(text);
        await notes.add(`sidebar (use-labels = true): ${folders.join(" | ")}`);
        checkListedOnce(folders, true);
      },
    },
    {
      id: "all-mail-view",
      needs: [
        "mailbox-tree-labels",
        "move",
        "archive",
        "delete",
        "live-update",
      ],
      run: async () => {
        await command(":cf", "All mail");
        const want = [plain, html, nonAscii, live].map(
          (message) => message.subject
        );
        const text = await waitFor(
          (current) => listsAll(listRows(current), want),
          "every message outside Trash in aerc's All mail"
        );
        if (listsAll(listRows(text), [attachment.subject])) {
          throw new Error("aerc's All mail lists the message in Trash");
        }
        await notes.add(
          `aerc's All mail lists the ${listRows(text).length} messages outside Trash and Junk, Archive included`
        );
      },
    },
  ];

  try {
    return await runClientChecks(context, stage, { checks, client, logPath });
  } finally {
    await rm(runtimeDir, { force: true, recursive: true });
  }
};

export const aerc: Suite = {
  name: "aerc",
  needsEdge: true,
  needsRelay: false,
  prepare,
  run,
  stagingUnsupported:
    "its messages are delivered through wrangler dev's /cdn-cgi/local/email and its send check reads what Miniflare's send_email stub wrote; a deployed Worker has neither",
  tablePath: path.resolve(import.meta.dir, "../expected/aerc.json"),
};
