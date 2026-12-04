import { poll } from "../mail";
import type { FixtureMessage } from "../messages";
import type { SeededUser } from "../seed";
import type { Mode } from "../suite";
// Bulwark's UI as the checks use it: selectors (Bulwark's own data-testid hooks where it has them,
// English labels where it does not; the page runs with locale en-US) and the steps built from them,
// each a few Playwright operations sent to the driver (src/bulwark/browser.ts).
import type { Browser } from "./browser";

/** A CSS attribute selector value, quoted. */
export const quoted = (value: string) => JSON.stringify(value);

/** Playwright's filter for the visible one of several matches (Bulwark renders some twice). */
export const VISIBLE = " >> visible=true";

export const row = (subject: string) =>
  `[data-testid="email-list-item"][data-subject=${quoted(subject)}]`;

/** A folder row of the user's own Account, not one of Bulwark's virtual views (`__...` ids). */
export const folder = (attribute: string, value: string) =>
  `[data-testid="folder-row"][${attribute}=${quoted(value)}]:not([data-mailbox-id^="__"])`;

export const INBOX = folder("data-folder-role", "inbox");
export const COMPOSER = '[data-testid="email-composer"]';
export const COMPOSER_TO = '[data-testid="composer-to"]';
/** Bulwark's virtual All mail view in the sidebar. */
export const ALL_MAIL_VIEW =
  '[data-testid="folder-row"][data-folder-name="__cross_all__"]';

export interface Row {
  "data-subject": string;
  "data-email-id": string;
  "data-unread": string;
}

export interface FolderRow {
  "data-folder-name": string;
  "data-mailbox-id": string;
  text: string;
}

const listed = (rows: Row[]) =>
  rows.length > 0
    ? rows.map((entry) => quoted(entry["data-subject"])).join(", ")
    : "nothing";

/** The steps the checks take in Bulwark's UI. */
export const bulwarkPage = ({ call }: Browser) => {
  const rows = () =>
    call<Row[]>("attributes", {
      names: ["data-subject", "data-email-id", "data-unread"],
      selector: '[data-testid="email-list-item"]',
    });
  const count = (selector: string) => call<number>("count", { selector });

  /** Waits until the message list's rows satisfy `test`; the error says what it lists. */
  const waitForRows = async (
    test: (subjects: string[]) => boolean,
    what: string,
    timeoutMs = 20_000
  ): Promise<Row[]> => {
    let shown: Row[] = [];
    await poll(
      async () => {
        shown = await rows();
        return test(shown.map((entry) => entry["data-subject"]))
          ? true
          : undefined;
      },
      what,
      timeoutMs
    ).catch(() => {
      throw new Error(`${what}; the list shows ${listed(shown)}`);
    });
    return shown;
  };

  /** The user's own folders, by the names the server gives them. */
  const ownFolders = async () => {
    const folders = await call<FolderRow[]>("attributes", {
      names: ["data-folder-name", "data-mailbox-id", "text"],
      selector: '[data-testid="folder-row"][data-folder-name]',
    });
    return folders.filter(
      (entry) => !entry["data-mailbox-id"].startsWith("__")
    );
  };

  /** Which view is up: mail (the folder list) or settings (its "Back to Mail" link). */
  const back = `text=Back to Mail${VISIBLE}`;
  const currentView = async () => {
    if ((await count(INBOX)) > 0) {
      return "mail";
    }
    return (await count(back)) > 0 ? "settings" : undefined;
  };

  /**
   * Closes the composer if one is open, discarding what it holds. With unsaved changes Bulwark
   * asks first (Escape opens that dialog and a second Escape cancels it, so Escape alone leaves
   * such a composer open).
   */
  const closeComposer = async () => {
    if ((await count(COMPOSER)) === 0) {
      return;
    }
    await call("click", { selector: `${COMPOSER} button[title="Close"]` });
    const discard = `${COMPOSER} [role="alertdialog"] button:text-is("Discard")`;
    await poll(async () => {
      if ((await count(discard)) > 0) {
        await call("click", { selector: discard });
      }
      return (await count(COMPOSER)) === 0 ? true : undefined;
    }, "the composer did not close");
  };

  /** Leaves dialogs, menus and the composer, and opens the mail view's Inbox. */
  const toInbox = async () => {
    await call("press", { key: "Escape" });
    await call("press", { key: "Escape" });
    await closeComposer();
    const view = await poll(
      currentView,
      "neither the mail view nor settings is shown"
    );
    if (view === "settings") {
      await call("click", { selector: back });
    }
    await call("click", { selector: INBOX });
  };

  const toSettings = async (tab: string) => {
    await call("press", { key: "Escape" });
    await call("click", { selector: `a[href*="/settings"]${VISIBLE}` });
    await call("click", { selector: `[data-testid="settings-tab-${tab}"]` });
  };

  /** The body of the open message: plain text in the page, HTML in its sandboxed frame. */
  const plainBody = () =>
    call<string>("text", { selector: ".email-content-text" });
  const htmlBody = () =>
    call<string>("frameText", {
      frame: 'iframe[title="Email content"]',
      selector: "body",
    });

  /** Opens the message and waits until `body` shows its body text. */
  const openMessage = async (
    message: FixtureMessage,
    body: () => Promise<string>
  ) => {
    await call("click", { selector: row(message.subject) });
    let shown = "";
    await poll(async () => {
      shown = await body().catch(() => "");
      return shown.includes(message.bodyText) ? true : undefined;
    }, "body").catch(() => {
      throw new Error(
        `"${message.subject}" was not shown with its body text; the viewer shows ${quoted(shown.slice(0, 200))}`
      );
    });
  };

  /** Opens the row's context menu and picks `item` (a `ctx-*` test id). */
  const contextAction = async (subject: string, item: string) => {
    await call("click", { button: "right", selector: row(subject) });
    await call("click", { selector: `[data-testid=${quoted(item)}]` });
  };

  /** Clicks one of the row's hover actions (`archive`, `delete`, ...). */
  const hoverAction = async (subject: string, action: string) => {
    await call("hover", { selector: row(subject) });
    await call("click", {
      selector: `${row(subject)} [data-testid="hover-action-${action}"]`,
    });
  };

  /**
   * Opens an empty composer, and waits for Bulwark to focus its To field, which it does on a
   * timer after the composer mounts: until then, that focus could land mid-way through typing
   * into another field.
   */
  const compose = async () => {
    await call("click", { selector: `button:has-text("Compose")${VISIBLE}` });
    await call("waitFor", { selector: COMPOSER });
    await poll(
      async () =>
        (await call<boolean>("evaluate", {
          expression: `document.activeElement?.closest(${quoted(COMPOSER_TO)}) != null`,
        }))
          ? true
          : undefined,
      "Bulwark did not focus the new composer's To field"
    );
  };

  const attach = (file: string) =>
    call("setInputFiles", {
      files: [file],
      selector: `${COMPOSER} input[type=file]`,
    });

  /**
   * Signs in: Basic with the login form (the Address and app password), Bearer with the access
   * token form (the app password).
   */
  const login = async (siteOrigin: string, mode: Mode, user: SeededUser) => {
    await call("goto", { url: `${siteOrigin}/` });
    if (mode === "basic") {
      await call("fill", { selector: "#username", value: user.address });
      await call("fill", { selector: "#password", value: user.appPassword });
    } else {
      await call("click", { selector: "text=Sign in with an access token" });
      await call("fill", {
        selector: "#access-token",
        value: user.appPassword,
      });
    }
    await call("click", { selector: 'button[type="submit"]' });
    await call("waitFor", { selector: INBOX, timeout: 30_000 });
  };

  return {
    attach,
    call,
    closeComposer,
    compose,
    contextAction,
    count,
    hoverAction,
    htmlBody,
    login,
    openMessage,
    ownFolders,
    plainBody,
    rows,
    toInbox,
    toSettings,
    waitForRows,
  };
};

export type BulwarkPage = ReturnType<typeof bulwarkPage>;
