/* oxlint-disable avoid-new,no-await-in-loop,no-bitwise,no-empty-function,no-promise-executor-return,no-unused-vars -- not a module: marionette.ts runs prelude.js and ops.js joined as the body of one async function in Thunderbird's chrome context, where these globals exist */
// Shared by the Thunderbird scripts: they run in the chrome context of the main window
// (marionette.ts), and read the run's endpoints from Thunderbird's environment.
const { MailServices } = ChromeUtils.importESModule(
  "resource:///modules/MailServices.sys.mjs"
);
const { MailUtils } = ChromeUtils.importESModule(
  "resource:///modules/MailUtils.sys.mjs"
);
const env = (name) => Services.env.get(name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (probe, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${ms / 1000} s: ${what}`);
    }
    await sleep(250);
  }
};
const imapServer = (user = env("CUBBY_PRIMARY")) =>
  MailServices.accounts.findServer(user, "127.0.0.1", "imap");
const root = (user) => imapServer(user).rootFolder;
const special = (flag, user) =>
  root(user).getFolderWithFlags(Ci.nsMsgFolderFlags[flag]);
/** A folder by its path from the account's root, `Trash/Later2` for a subfolder. */
const named = (name, user) => {
  let folder = root(user);
  for (const part of name.split("/")) {
    folder = folder.getChildNamed(part);
  }
  return folder;
};
const headers = (folder) => [...folder.msgDatabase.enumerateMessages()];
const bySubject = (folder, subject) =>
  headers(folder).find((header) =>
    header.mime2DecodedSubject.includes(subject)
  );
/**
 * Updates a folder from the server and resolves when the update ends, or after 60 s: the listener
 * is never called while an update of the folder is already running.
 */
const refresh = (folder) =>
  Promise.race([
    sleep(60_000).then(() => "timeout"),
    new Promise((resolve) => {
      folder
        .QueryInterface(Ci.nsIMsgImapMailFolder)
        .updateFolderWithListener(top.msgWindow ?? null, {
          OnStartRunningUrl() {},
          OnStopRunningUrl(_url, status) {
            resolve(status);
          },
        });
    }),
  ]);
const ROLES = ["Inbox", "Drafts", "SentMail", "Trash", "Junk", "Archive"];
/** A folder's shown name and the special-use roles Thunderbird gave it. */
const describe = (folder) => ({
  name: folder.localizedName ?? folder.name,
  roles: ROLES.filter((role) => folder.flags & Ci.nsMsgFolderFlags[role]),
});
