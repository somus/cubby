/* oxlint-disable avoid-new,no-await-in-loop,no-bitwise,no-empty-function,prefer-destructuring,prefer-module,require-await,switch-case-braces -- not a module: the second half of the script prelude.js starts (see there); its top-level returns and XPCOM listener stubs are that context's */
// The Thunderbird actions the checklist drivers take, run after prelude.js: `args[0]` names the
// action, the rest are its arguments. Each goes through Thunderbird's own mail APIs, the ones its UI
// commands call, and returns what the driver checks.
const [action, ...rest] = args;
const inbox = () => special("Inbox");
const header = (subject, folder = inbox()) => {
  const found = bySubject(folder, subject);
  if (!found) {
    throw new Error(`no message "${subject}" in ${folder.name}`);
  }
  return found;
};
const listener = () => {
  let done;
  const finished = new Promise((resolve) => {
    done = resolve;
  });
  return {
    // Settles when the operation ends, or after 30 s: the drivers check the outcome on the server.
    finished: Promise.race([
      finished,
      sleep(30_000).then(() => "no callback in 30 s"),
    ]),
    QueryInterface: ChromeUtils.generateQI([
      "nsIMsgCopyServiceListener",
      "nsIUrlListener",
    ]),
    OnStartCopy() {},
    OnProgress() {},
    SetMessageKey() {},
    GetMessageId() {},
    OnStopCopy(status) {
      done(status);
    },
    OnStartRunningUrl() {},
    OnStopRunningUrl(_url, status) {
      done(status);
    },
  };
};
const composeWindows = () => [...Services.wm.getEnumerator("msgcompose")];
/** The prompts open now: each a window of its own or a dialog inside one. */
const prompts = () => {
  const docs = [];
  for (const win of Services.wm.getEnumerator(null)) {
    docs.push(win.document);
    for (const frame of win.document.querySelectorAll("browser, iframe")) {
      if (frame.contentDocument) {
        docs.push(frame.contentDocument);
      }
    }
  }
  return docs.filter((doc) => doc.documentURI.includes("commonDialog"));
};
/** A prompt as "title: text". */
const promptText = (doc) =>
  `${doc.querySelector("#infoTitle")?.textContent || doc.title}: ${doc.querySelector("#infoBody")?.textContent}`;
/** Opens a compose window from the given fields and waits until its editor is ready. */
const compose = async ({
  to,
  subject,
  body,
  from,
  dsn,
  receipt,
  attachment,
}) => {
  const before = new Set(composeWindows());
  const fields = Cc[
    "@mozilla.org/messengercompose/composefields;1"
  ].createInstance(Ci.nsIMsgCompFields);
  fields.to = to;
  fields.subject = subject;
  fields.body = body;
  if (attachment) {
    const file = new FileUtils.File(attachment);
    const part = Cc[
      "@mozilla.org/messengercompose/attachment;1"
    ].createInstance(Ci.nsIMsgAttachment);
    part.url = Services.io.newFileURI(file).spec;
    part.name = file.leafName;
    fields.addAttachment(part);
  }
  const params = Cc[
    "@mozilla.org/messengercompose/composeparams;1"
  ].createInstance(Ci.nsIMsgComposeParams);
  params.composeFields = fields;
  params.format = Ci.nsIMsgCompFormat.PlainText;
  params.type = Ci.nsIMsgCompType.New;
  params.identity = MailServices.accounts.allIdentities.find(
    (identity) => identity.email === (from ?? env("CUBBY_PRIMARY"))
  );
  MailServices.compose.OpenComposeWindowWithParams(null, params);
  const win = await until(
    () =>
      composeWindows().find(
        (w) => !before.has(w) && w.gMsgCompose && w.gLoadingComplete
      ),
    60_000,
    "the compose window"
  );
  // The window sets both from the identity as it loads; the Options menu's toggles set them here.
  win.gMsgCompose.compFields.DSN = Boolean(dsn);
  win.gMsgCompose.compFields.returnReceipt = Boolean(receipt);
  await sleep(1000);
  return win;
};
const { FileUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/FileUtils.sys.mjs"
);

switch (action) {
  case "setup": {
    const [who = "PRIMARY", name = "Primary"] = rest;
    const user = env(`CUBBY_${who}`);
    const password = env(`CUBBY_${who}_PASSWORD`);
    const server = MailServices.accounts.createIncomingServer(
      user,
      "127.0.0.1",
      "imap"
    );
    server.port = Number(env("CUBBY_IMAP_PORT"));
    server.socketType = Ci.nsMsgSocketType.SSL;
    server.authMethod = Ci.nsMsgAuthMethod.passwordCleartext;
    server.password = password;
    server.prettyName = name;
    const smtp = MailServices.outgoingServer
      .createServer("smtp")
      .QueryInterface(Ci.nsISmtpServer);
    smtp.hostname = "127.0.0.1";
    smtp.port = Number(env("CUBBY_SMTP_PORT"));
    smtp.socketType = Ci.nsMsgSocketType.SSL;
    smtp.authMethod = Ci.nsMsgAuthMethod.passwordCleartext;
    smtp.username = user;
    smtp.password = password;
    const identity = MailServices.accounts.createIdentity();
    identity.fullName = name;
    identity.email = user;
    identity.smtpServerKey = smtp.key;
    const account = MailServices.accounts.createAccount();
    account.incomingServer = server;
    account.addIdentity(identity);
    if (who === "PRIMARY") {
      MailServices.accounts.defaultAccount = account;
    }
    server.performExpand(top.msgWindow);
    await until(
      () => server.rootFolder.subFolders.length >= 6,
      60_000,
      "the folder list"
    );
    return server.rootFolder.subFolders.map(describe);
  }
  case "identity": {
    // A second identity on the primary account, with another User's Address as From.
    const [email] = rest;
    const account = MailServices.accounts.defaultAccount;
    const identity = MailServices.accounts.createIdentity();
    identity.fullName = "Other";
    identity.email = email;
    identity.smtpServerKey = account.defaultIdentity.smtpServerKey;
    account.addIdentity(identity);
    return identity.key;
  }
  case "folders": {
    const all = [];
    const walk = (folder, path) => {
      for (const child of folder.subFolders) {
        all.push({
          path: `${path}${child.localizedName ?? child.name}`,
          ...describe(child),
        });
        walk(child, `${path}${child.localizedName ?? child.name}/`);
      }
    };
    walk(root(), "");
    return all;
  }
  case "show-inbox": {
    window.gTabmail.currentAbout3Pane.displayFolder(inbox().URI);
    await refresh(inbox());
    return inbox().getTotalMessages(false);
  }
  case "wait-total": {
    const [count] = rest;
    const start = Date.now();
    // The folder's database, not getTotalMessages(), which is the folder cache's count; under
    // Marionette's ten-minute script timeout.
    window.gTabmail.currentAbout3Pane.displayFolder(inbox().URI);
    await until(
      () => headers(inbox()).length >= Number(count),
      540_000,
      `${count} messages`
    );
    return { ms: Date.now() - start, total: headers(inbox()).length };
  }
  case "open": {
    const [subject] = rest;
    const found = header(subject);
    window.gTabmail.currentAbout3Pane.displayFolder(inbox().URI);
    window.gTabmail.currentAbout3Pane.threadTree.selectedIndex =
      window.gTabmail.currentAbout3Pane.gDBView.findIndexOfMsgHdr(found, true);
    const text = await until(
      () => {
        const browser =
          window.gTabmail.currentAboutMessage?.getMessagePaneBrowser();
        return browser?.contentDocument?.body?.textContent?.trim();
      },
      30_000,
      "the message body"
    );
    return text.slice(0, 200);
  }
  case "size": {
    return inbox().sizeOnDisk;
  }
  case "mark": {
    const [what, subject] = rest;
    const found = header(subject);
    const folder = found.folder;
    if (what === "read" || what === "unread") {
      folder.markMessagesRead([found], what === "read");
    } else if (what === "flag") {
      folder.markMessagesFlagged([found], true);
    } else if (what === "tag") {
      folder.addKeywordsToMessages([found], "$label1");
    }
    return what;
  }
  case "wait-flagged": {
    const [subject] = rest;
    const start = Date.now();
    await until(
      () => bySubject(inbox(), subject)?.isFlagged,
      90_000,
      `"${subject}" flagged`
    );
    return Date.now() - start;
  }
  case "move": {
    const [subject, target] = rest;
    const found = header(subject);
    const done = listener();
    MailServices.copy.copyMessages(
      found.folder,
      [found],
      named(target),
      true,
      done,
      top.msgWindow,
      true
    );
    return await done.finished;
  }
  case "delete": {
    const [subject, from = "Inbox"] = rest;
    const folder = from === "Trash" ? special("Trash") : inbox();
    if (from === "Trash") {
      await refresh(folder);
    }
    const done = listener();
    folder.deleteMessages(
      [header(subject, folder)],
      top.msgWindow,
      false,
      false,
      done,
      true
    );
    return await done.finished;
  }
  case "empty-trash": {
    const done = listener();
    special("Trash").emptyTrash(done);
    return await done.finished;
  }
  case "folder": {
    // create <name> [parent] | rename <name> <new name> | delete <name>
    const [what, name, other] = rest;
    if (what === "create") {
      const parent = other ? named(other) : root();
      parent.createSubfolder(name, top.msgWindow);
      await until(() => parent.getChildNamed(name), 30_000, `${name} created`);
    } else if (what === "rename") {
      named(name).rename(other, top.msgWindow);
      await until(() => root().getChildNamed(other), 30_000, `${name} renamed`);
    } else if (what === "delete") {
      // In Trash, deleteSelf asks through the window to confirm a permanent delete; without a
      // window it does not ask.
      const folder = named(name);
      folder.deleteSelf(
        folder.isSpecialFolder(Ci.nsMsgFolderFlags.Trash, true)
          ? null
          : top.msgWindow
      );
      await sleep(5000);
    }
    return await (async () =>
      root().subFolders.map((f) => f.localizedName ?? f.name))();
  }
  case "draft": {
    const [subject] = rest;
    const win = await compose({
      to: env("CUBBY_SECONDARY"),
      subject,
      body: "First version.",
    });
    win.SaveAsDraft();
    await sleep(5000);
    win.GetCurrentEditor().document.body.textContent = "Second version.";
    win.gContentChanged = true;
    win.SaveAsDraft();
    await sleep(5000);
    win.gContentChanged = false;
    win.close();
    return "saved twice";
  }
  case "prompts": {
    // Open prompts, a password prompt among them.
    return [...Services.wm.getEnumerator(null)].filter((win) =>
      win.document.documentURI.includes("commonDialog")
    ).length;
  }
  case "using-subscription": {
    return imapServer().getBoolValue("using_subscription");
  }
  case "get-messages": {
    await refresh(inbox());
    return true;
  }
  case "wait-message": {
    const [subject, seconds = "120"] = rest;
    const start = Date.now();
    await until(
      () => bySubject(inbox(), subject),
      Number(seconds) * 1000,
      `"${subject}" listed`
    );
    return Date.now() - start;
  }
  case "send": {
    // send <json fields>: waits for the window to close (sent) or 60 s (the send failed and
    // Thunderbird kept the window open with its error).
    const [json] = rest;
    const win = await compose(JSON.parse(json));
    win.goDoCommand("cmd_sendNow");
    const closed = await until(() => win.closed, 60_000, "the send").catch(
      () => false
    );
    return { sent: Boolean(closed) };
  }
  case "close-compose": {
    for (const win of composeWindows()) {
      win.gContentChanged = false;
      win.close();
    }
    return composeWindows().length;
  }
  case "watch-alerts": {
    // Keeps each alert the mail session raises (a server's NO shown to the user among them) in a
    // window global the `alerts` action reads; returning false leaves Thunderbird to show it as it
    // would.
    window.checklistAlerts ??= [];
    if (!window.checklistAlertListener) {
      window.checklistAlertListener = {
        QueryInterface: ChromeUtils.generateQI(["nsIMsgUserFeedbackListener"]),
        onAlert(message) {
          window.checklistAlerts.push(message);
          return false;
        },
        onStatus() {},
      };
      MailServices.mailSession.addUserFeedbackListener(
        window.checklistAlertListener
      );
    }
    return true;
  }
  case "alerts": {
    // The alerts kept since the last call and the prompts open now (a separate window, or a
    // dialog inside one) as "title: text", and whether each compose window is still saving or
    // sending. `alerts close` dismisses the prompts (Cancel where shown, else OK) and keeps reading
    // until none opens for 3 s, as Thunderbird opens some only after another closes.
    const [what] = rest;
    const seen = [];
    if (what === "close") {
      let quiet = 0;
      while (quiet < 3) {
        const open = prompts();
        quiet = open.length === 0 ? quiet + 1 : 0;
        for (const doc of open) {
          seen.push(promptText(doc));
          const dialog = doc.querySelector("dialog");
          if (dialog.getButton("cancel")?.hidden === false) {
            dialog.cancelDialog();
          } else {
            dialog.acceptDialog();
          }
        }
        await sleep(1000);
      }
    } else {
      seen.push(...prompts().map(promptText));
    }
    return {
      alerts: window.checklistAlerts?.splice(0) ?? [],
      compose: composeWindows().map((win) => ({
        saving: Boolean(win.gSaveOperationInProgress),
        sending: Boolean(win.gSendOperationInProgress),
      })),
      prompts: seen,
    };
  }
  case "open-folder": {
    // Shows a folder and updates it from the server, as selecting it in the folder pane does.
    const [name] = rest;
    window.gTabmail.currentAbout3Pane.displayFolder(named(name).URI);
    await refresh(named(name));
    await sleep(2000);
    window.gTabmail.currentAbout3Pane.displayFolder(inbox().URI);
    return true;
  }
  case "state": {
    // Where Thunderbird shows a message and its read and starred state: each folder whose
    // database holds it.
    const [subject] = rest;
    const all = [];
    const walk = (folder) => {
      for (const child of folder.subFolders) {
        all.push(child);
        walk(child);
      }
    };
    walk(root());
    return all.flatMap((folder) =>
      headers(folder)
        .filter((found) => found.mime2DecodedSubject.includes(subject))
        .map((found) => ({
          deleted: Boolean(found.flags & Ci.nsMsgMessageFlags.IMAPDeleted),
          flagged: found.isFlagged,
          folder: folder.localizedName ?? folder.name,
          read: found.isRead,
        }))
    );
  }
  case "save-draft": {
    // Saves one draft and waits the given seconds, leaving the window and any prompt open.
    const [subject, seconds = "30"] = rest;
    const win = await compose({
      to: env("CUBBY_SECONDARY"),
      subject,
      body: "A draft.",
    });
    win.SaveAsDraft();
    await sleep(Number(seconds) * 1000);
    return { windowOpen: !win.closed };
  }
  case "quota": {
    const quotas = inbox().QueryInterface(Ci.nsIMsgImapMailFolder).getQuota();
    return quotas.map((quota) => ({
      name: quota.name,
      usage: quota.usage,
      limit: quota.limit,
    }));
  }
  default:
    throw new Error(`unknown action ${action}`);
}
