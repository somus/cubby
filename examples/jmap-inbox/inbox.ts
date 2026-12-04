// List the newest unread Emails in the Inbox over plain JMAP (RFC 8620, RFC 8621), then, with
// --archive, mark the newest one read and file it into Archive. No SDK: only fetch.
//
//   CUBBY_URL=https://mail.example.com CUBBY_APP_PASSWORD=... node inbox.ts [--archive]

const origin = process.env.CUBBY_URL;
const password = process.env.CUBBY_APP_PASSWORD;
if (!(origin && password)) {
  throw new Error("Set CUBBY_URL and CUBBY_APP_PASSWORD");
}
const archive = process.argv.includes("--archive");

// Every request carries the app password; Bearer is the simplest form.
const auth = { Authorization: `Bearer ${password}` };

// A capability names a part of JMAP. The Session lists those the server has; a request names in
// `using` the ones its methods need, and a method outside them is refused (`unknownMethod`).
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";

type Invocation = [name: string, args: Record<string, unknown>, callId: string];

// 1. The Session: who you are, which Accounts you reach and where the API lives. Take every URL
// from it rather than building your own.
const sessionResponse = await fetch(new URL("/.well-known/jmap", origin), {
  headers: auth,
});
if (!sessionResponse.ok) {
  throw new Error(`Session: HTTP ${sessionResponse.status}`);
}
const session = (await sessionResponse.json()) as {
  apiUrl: string;
  primaryAccounts: Record<string, string>;
  username: string;
};

// A credential can reach several Accounts (its own and any shared with it), so every method call
// names one. The primary Account for mail is the User's own.
const accountId = session.primaryAccounts[MAIL];
if (!accountId) {
  throw new Error("This credential reaches no mail Account");
}

// One POST to apiUrl carries several method calls, run in order. Each answer comes back tagged
// with the call id you gave it. A failed call is an ["error", {type}, callId] answer, not an HTTP
// error, so look at every answer's name.
const jmap = async (methodCalls: Invocation[]): Promise<Invocation[]> => {
  const response = await fetch(session.apiUrl, {
    body: JSON.stringify({ methodCalls, using: [CORE, MAIL] }),
    headers: { ...auth, "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  const { methodResponses } = (await response.json()) as {
    methodResponses: Invocation[];
  };
  for (const [name, args, callId] of methodResponses) {
    if (name === "error") {
      throw new Error(`Call ${callId} failed: ${JSON.stringify(args)}`);
    }
  }
  return methodResponses;
};

// 2. Find the Inbox and Archive by role: names are the User's to change, roles are not.
const [[, mailboxes]] = (await jmap([
  ["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "m"],
])) as [Invocation];
const byRole = new Map(
  (mailboxes.list as { id: string; role: string | null }[]).map((mailbox) => [
    mailbox.role,
    mailbox.id,
  ])
);
const inboxId = byRole.get("inbox");
const archiveId = byRole.get("archive");
if (!(inboxId && archiveId)) {
  throw new Error("The Account has no Inbox or no Archive");
}

// 3. Query and fetch in one round trip. Email/query returns only ids; Email/get takes them by a
// back-reference ("#ids" with resultOf), so the server feeds the first call's answer into the
// second without the ids coming back to you first.
const [[, query], [, got]] = (await jmap([
  [
    "Email/query",
    {
      accountId,
      filter: { inMailbox: inboxId, notKeyword: "$seen" },
      limit: 10,
      sort: [{ isAscending: false, property: "receivedAt" }],
    },
    "q",
  ],
  [
    "Email/get",
    {
      "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
      accountId,
      properties: ["id", "from", "subject", "receivedAt"],
    },
    "g",
  ],
])) as [Invocation, Invocation];

interface Email {
  id: string;
  from: { email: string; name: string | null }[] | null;
  subject: string | null;
  receivedAt: string;
}
// Email/get answers in no promised order; Email/query's ids carry the sort.
const byId = new Map((got.list as Email[]).map((email) => [email.id, email]));
const emails = (query.ids as string[]).flatMap((id) => byId.get(id) ?? []);

console.log(`${session.username}: ${emails.length} unread in the Inbox`);
for (const email of emails) {
  const [sender] = email.from ?? [];
  const from = sender?.name
    ? `${sender.name} <${sender.email}>`
    : sender?.email;
  console.log(
    `${email.receivedAt}  ${from ?? "(no sender)"}  ${email.subject ?? "(no subject)"}`
  );
}

// 4. Mark the newest read and file it into Archive. Every type has a state string, and every /get
// and /set answers with it. Keep the state from your last read: Email/changes from it says what
// moved since, which is how a client stays in sync without reading everything again.
const [newest] = emails;
if (archive && newest) {
  const [[, set], [, changes]] = (await jmap([
    [
      "Email/set",
      {
        accountId,
        // A patch: each key is a path into the Email; true adds, null removes.
        update: {
          [newest.id]: {
            "keywords/$seen": true,
            [`mailboxIds/${archiveId}`]: true,
            [`mailboxIds/${inboxId}`]: null,
          },
        },
      },
      "s",
    ],
    ["Email/changes", { accountId, sinceState: got.state }, "c"],
  ])) as [Invocation, Invocation];
  if (set.notUpdated) {
    throw new Error(`Not updated: ${JSON.stringify(set.notUpdated)}`);
  }
  console.log(`Archived ${newest.id} and marked it read`);
  console.log(
    `Email state ${String(set.oldState)} -> ${String(set.newState)}; changed since the read: ${JSON.stringify(changes.updated)}`
  );
}
