import type { BlobAccess } from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";
import { describe, expect, test, vi } from "vitest";

import { migrateAccount } from "../../src/account/persistence";
import {
  childNoticeText,
  DIGEST_FIRST_LINES,
  DIGEST_NEWEST_LINES,
  MAX_SHARE_ALARMS_PER_DAY,
  noticeText,
  SHARE_DIGEST_COPY_JOB,
  shareAlarmJob,
  shareChildAlarmJob,
  shareDigestCopyJob,
} from "../../src/account/share-alarm";
import { changeForHub, typesOfKinds } from "../../src/account/sharing";
import type { SharingJobContext } from "../../src/account/sharing";
import type { AccountSettings, DirectoryRpc } from "../../src/contracts";

describe("a sharee's hub", () => {
  test("hears only the types its shares show, and no delivered Emails", () => {
    const types = JSON.stringify(typesOfKinds(["AddressBook"]));
    expect(
      changeForHub(
        {
          accountId: "a",
          changed: { AddressBook: "1.4", ContactCard: "1.4", Email: "1.4" },
          delivered: ["e1"],
        },
        types
      )
    ).toEqual({
      accountId: "a",
      changed: { AddressBook: "1.4", ContactCard: "1.4" },
    });
  });

  test("of every other hub, the whole change", () => {
    const change = {
      accountId: "a",
      changed: { Email: "1.4" },
      delivered: ["e1"],
    };
    expect(changeForHub(change, null)).toBe(change);
  });
});

const CHANGE = {
  actorUserId: "u",
  after: "lrwite",
  at: Date.parse("2026-10-23T10:00:00Z"),
  before: "",
  credential: { kind: "appPassword" as const, label: "Bulwark" },
  kind: "AddressBook" as const,
  name: "Family",
  objectId: "3",
  principalId: "p-b",
};

/** An Account store and the sharing jobs' context over it, with a Directory that names Bob. */
const alarmContext = () => {
  const db = openNodeDb();
  migrate(db);
  migrateAccount(db);
  const now = CHANGE.at;
  const store = new AccountStore(db, { now: () => now });
  store.initialize("a1");
  const blobs = new Map<string, Uint8Array>();
  const blobAccess: BlobAccess = {
    read: (blobId) => Promise.resolve(blobs.get(blobId) ?? null),
    readRange: () => Promise.resolve(null),
    storeMessage: (raw) => {
      const hash = `h${blobs.size}`;
      blobs.set(`b${hash}`, raw);
      return Promise.resolve({ hash, size: raw.byteLength });
    },
  };
  const shareAlarmCopy = vi.fn(() => Promise.resolve());
  const context: SharingJobContext = {
    accountId: "a1",
    blobs: blobAccess,
    db,
    directory: {
      principalLabel: (_ctx: unknown, principalId: string) =>
        Promise.resolve(
          principalId === "p-x"
            ? { email: "mallory@evil.example", name: "Mallory" }
            : { email: "bob@example.com", name: "Bob" }
        ),
      shareAlarmCopy,
    } as unknown as DirectoryRpc,
    internal: { marker: "m", requestId: "r" } as SharingJobContext["internal"],
    now,
    reachAccount: () => {
      throw new Error("no other Account here");
    },
    settings: { addresses: ["me@example.org"] } as AccountSettings,
    store,
    waitUntil: () => {},
  };
  const decoder = new TextDecoder();
  /** The text of every protected Inbox notice. */
  const protectedNotices = () =>
    db
      .exec<{ blobHash: string }>(
        "SELECT e.blobHash FROM protected_emails p JOIN emails e ON e.id = p.emailId"
      )
      .map(({ blobHash }) => decoder.decode(blobs.get(`b${blobHash}`)));
  return { context, protectedNotices, shareAlarmCopy };
};

/** Runs one `share alarm` job for a share with `principalId`, `minutes` after CHANGE. */
const alarm = (
  context: SharingJobContext,
  principalId: string,
  minutes: number
) => {
  const at = CHANGE.at + minutes * 60_000;
  return shareAlarmJob(
    { ...context, now: at },
    { id: 0, payloadJson: JSON.stringify({ ...CHANGE, at, principalId }) }
  );
};

describe("the owner's notice", () => {
  test("names the collection, the sharee, the rights and the credential", () => {
    const mail = noticeText(CHANGE, { email: "bob@example.com", name: "Bob" });
    expect(mail.subject).toBe('You shared the address book "Family"');
    expect(mail.text).toContain('shared with "Bob" <bob@example.com> (p-b).');
    expect(mail.text).toContain('the app password "Bulwark"');
    expect(mail.text).toContain("2026-10-23T10:00:00.000Z");
    // A sharee whose User is gone is named by their Principal id.
    expect(noticeText(CHANGE, null).text).toContain("shared with p-b.");
  });

  test(`past ${MAX_SHARE_ALARMS_PER_DAY} a day, a real share hidden behind harmless ones is in the day's one digest`, async () => {
    const { context, protectedNotices, shareAlarmCopy } = alarmContext();
    for (let n = 0; n < MAX_SHARE_ALARMS_PER_DAY; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each run reads the notices the last stored
      await alarm(context, "p-b", n);
    }
    expect(protectedNotices()).toHaveLength(MAX_SHARE_ALARMS_PER_DAY);
    // The attack: the cap is spent, then the real share.
    await alarm(context, "p-x", 30);
    let notices = protectedNotices();
    expect(notices).toHaveLength(MAX_SHARE_ALARMS_PER_DAY + 1);
    expect(notices.filter((text) => text.includes("Mallory"))).toHaveLength(1);
    // More changes replace the digest: still one extra notice, listing both.
    await alarm(context, "p-b", 40);
    notices = protectedNotices();
    expect(notices).toHaveLength(MAX_SHARE_ALARMS_PER_DAY + 1);
    const digest = notices.find((text) => text.includes("Mallory"));
    expect(digest).toContain("2 more share changes");
    // The digest is copied twice: at its first change, and when its day is over.
    expect(shareAlarmCopy).toHaveBeenCalledTimes(MAX_SHARE_ALARMS_PER_DAY);
    const copyJobs = context.db.exec<{ dueAt: number; payloadJson: string }>(
      "SELECT dueAt, payloadJson FROM jobs WHERE kind = ? ORDER BY dueAt",
      SHARE_DIGEST_COPY_JOB
    );
    const opened = CHANGE.at + 30 * 60_000;
    expect(copyJobs.map((job) => job.dueAt)).toEqual([
      opened,
      opened + 86_400_000,
    ]);
    for (const job of copyJobs) {
      // oxlint-disable-next-line no-await-in-loop -- the copies go in order
      await shareDigestCopyJob(context, job.payloadJson);
    }
    expect(shareAlarmCopy).toHaveBeenCalledTimes(MAX_SHARE_ALARMS_PER_DAY + 2);
    expect(shareAlarmCopy).toHaveBeenLastCalledWith(
      context.internal,
      "a1",
      expect.objectContaining({
        text: expect.stringContaining('"Mallory" <mallory@evil.example> (p-x)'),
      })
    );
  });

  test(`a flood after the real share cannot push it out of the digest`, async () => {
    const { context, protectedNotices } = alarmContext();
    const flood = DIGEST_FIRST_LINES + DIGEST_NEWEST_LINES;
    for (let n = 0; n <= MAX_SHARE_ALARMS_PER_DAY + flood; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each run reads the notices the last stored
      await alarm(context, n === MAX_SHARE_ALARMS_PER_DAY ? "p-x" : "p-b", n);
    }
    const notices = protectedNotices();
    expect(notices).toHaveLength(MAX_SHARE_ALARMS_PER_DAY + 1);
    const digest = notices.find((text) => text.includes("more in between"));
    // 51 changes past the cap: the first 10 (the real one first), 1 counted, the newest 40.
    expect(digest).toContain("51 more share changes");
    expect(digest).toContain("... 1 more in between");
    expect(digest).toContain('"Mallory" <mallory@evil.example> (p-x)');
  });
});

/**
 * Runs one `share child alarm` job for a child `principalId` made, `minutes` after CHANGE: made
 * in the store, and destroyed again when `destroyed`.
 */
const childAlarm = (
  context: SharingJobContext,
  principalId: string,
  minutes: number,
  destroyed = false
) => {
  const at = CHANGE.at + minutes * 60_000;
  const id = context.store.createMailbox(`Trips ${minutes}`).unwrap();
  if (destroyed) {
    context.store.destroyMailbox(id, false).unwrap();
  }
  return shareChildAlarmJob(
    { ...context, now: at },
    {
      id: 0,
      payloadJson: JSON.stringify({
        actorUserId: `user-${principalId}`,
        at,
        credential: CHANGE.credential,
        name: `Trips ${minutes}`,
        objectId: id,
        principalId,
        shares: 3,
      }),
    }
  );
};

/** Runs one `share child alarm` job for a Mailbox `principalId` destroyed, `minutes` after CHANGE. */
const destroyAlarm = (
  context: SharingJobContext,
  principalId: string,
  minutes: number
) => {
  const at = CHANGE.at + minutes * 60_000;
  return shareChildAlarmJob(
    { ...context, now: at },
    {
      id: 0,
      payloadJson: JSON.stringify({
        actorUserId: `user-${principalId}`,
        at,
        credential: CHANGE.credential,
        destroyed: true,
        name: `Old ${minutes}`,
        objectId: String(1000 + minutes),
        principalId,
        shares: 2,
      }),
    }
  );
};

describe("the owner's notice of a child made through a share (ADR 0057 D4)", () => {
  test("is one a maker a rolling day", async () => {
    const { context, protectedNotices, shareAlarmCopy } = alarmContext();
    await childAlarm(context, "p-x", 0);
    let notices = protectedNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(
      '"Mallory" <mallory@evil.example> (p-x) made the folder "Trips 0"'
    );
    expect(notices[0]).toContain("with 3 Principals, them first");
    // The same maker's next children that day tell nothing; another maker's does.
    await childAlarm(context, "p-x", 5);
    await childAlarm(context, "p-x", 600);
    expect(protectedNotices()).toHaveLength(1);
    await childAlarm(context, "p-b", 6);
    expect(protectedNotices()).toHaveLength(2);
    // A day after the first, the maker is told of again.
    await childAlarm(context, "p-x", 24 * 60 + 1);
    notices = protectedNotices();
    expect(notices).toHaveLength(3);
    expect(notices.at(-1)).toContain('"Trips 1441"');
    expect(shareAlarmCopy).toHaveBeenCalledTimes(3);
  });

  test("shows a name, display name or label the sharee chose quoted, on one line and cut short", () => {
    const mail = childNoticeText(
      {
        at: CHANGE.at,
        credential: { kind: "appPassword", label: "x\r\nBcc: a@b" },
        name: `Trips\r\nSubject: urgent\u202Etxt.exe "${"y".repeat(200)}`,
        objectId: "9",
        principalId: "p-x",
        shares: 1,
      },
      { email: "mallory@evil.example", name: "Mal\nlory\u0085\u2028" }
    );
    expect(mail.subject).toBe(
      '"Mal\uFFFDlory\uFFFD\uFFFD" made a folder in one you shared'
    );
    const [first, , made] = mail.text.split("\n");
    expect(first).toBe(
      `"Mal\uFFFDlory\uFFFD\uFFFD" <mallory@evil.example> (p-x) made the folder "Trips\uFFFD\uFFFDSubject: urgent\uFFFDtxt.exe \\"${"y".repeat(68)}..." of this account in a folder shared with them.`
    );
    expect(made).toContain('the app password "x\uFFFD\uFFFDBcc: a@b"');
    expect(mail.text.split("\n")).toHaveLength(6);
  });

  test("tells of a child destroyed since, from its payload", async () => {
    const { context, protectedNotices } = alarmContext();
    await childAlarm(context, "p-x", 0, true);
    expect(protectedNotices()).toHaveLength(1);
    expect(protectedNotices()[0]).toContain('made the folder "Trips 0"');
  });

  test("tells of a child made and destroyed at once through a share, and of none an IMAP CREATE undid", async () => {
    const { context, protectedNotices } = alarmContext();
    const { store, db } = context;
    const family = store.createMailbox("Family").unwrap();
    const owner = {
      credential: null,
      principalId: "a1",
      role: "admin" as const,
      userId: "user-a1",
    };
    store
      .setMailboxShares(family, [{ letters: "lrskx", principalId: "p-x" }], {
        actor: owner,
        targets: new Map([["p-x", { userId: "user-p-x" }]]),
      })
      .unwrap();
    db.run("DELETE FROM jobs");
    const maker = {
      credential: CHANGE.credential,
      principalId: "p-x",
      role: null,
      userId: "user-p-x",
    };
    const creator = () => ({
      access: store.shareAccess("p-x", "user-p-x"),
      role: "",
      sharesOnly: true,
    });
    const make = (name: string) =>
      store
        .createMailbox(
          name,
          family,
          {},
          "user-p-x",
          maker,
          undefined,
          creator()
        )
        .unwrap();
    // A level an IMAP CREATE undid leaves no notice: the undo is the server's.
    store.undoMailboxCreate(make("Undone"), maker, true);
    const childJobs = () =>
      db.exec<{ id: number; payloadJson: string }>(
        "SELECT id, payloadJson FROM jobs WHERE kind = 'share child alarm' ORDER BY id"
      );
    expect(childJobs()).toEqual([]);
    // Made and destroyed by the sharee before the job runs: the owner is still told of it.
    const gone = make("Gone");
    store.destroyMailbox(gone, false, maker, null, creator()).unwrap();
    const jobs = childJobs();
    expect(jobs.map((job) => JSON.parse(job.payloadJson).destroyed)).toEqual([
      undefined,
      true,
    ]);
    for (const job of jobs) {
      // oxlint-disable-next-line no-await-in-loop -- the jobs run in order
      await shareChildAlarmJob(context, job);
    }
    // One notice of each kind a maker a day (D10): the make, and the destroy.
    const told = protectedNotices();
    expect(told).toHaveLength(2);
    expect(told[0]).toContain('made the folder "Gone"');
    expect(told[1]).toContain('deleted the folder "Gone"');
    // A retry of the destroy's job, from the payload it stored, tells nothing again.
    const retried = childJobs().find((job) => job.id === jobs[1]?.id);
    expect(retried?.payloadJson).toContain('"stored"');
    if (retried !== undefined) {
      await shareChildAlarmJob(context, retried);
    }
    expect(protectedNotices()).toHaveLength(2);
  });

  test("is one of each kind a maker a rolling day: their children and their destroys apart", async () => {
    const { context, protectedNotices } = alarmContext();
    await destroyAlarm(context, "p-x", 0);
    await destroyAlarm(context, "p-x", 5);
    expect(protectedNotices()).toHaveLength(1);
    expect(protectedNotices()[0]).toContain(
      '"Mallory" deleted a folder you shared'
    );
    expect(protectedNotices()[0]).toContain(
      "Folders they delete in the next day are not told again"
    );
    await childAlarm(context, "p-x", 6);
    await childAlarm(context, "p-x", 7);
    expect(protectedNotices()).toHaveLength(2);
    await destroyAlarm(context, "p-x", 24 * 60 + 1);
    expect(protectedNotices()).toHaveLength(3);
    expect(protectedNotices().at(-1)).toContain('"Old 1441"');
  });

  test("tells of a folder a sharee destroyed through their share", async () => {
    const { context, protectedNotices } = alarmContext();
    const id = context.store.createMailbox("Old").unwrap();
    await shareChildAlarmJob(context, {
      id: 0,
      // A job queued while the payload carried actorUserId, which nothing reads, still runs.
      payloadJson: JSON.stringify({
        actorUserId: "user-p-x",
        at: CHANGE.at,
        credential: CHANGE.credential,
        destroyed: true,
        name: "Old",
        objectId: id,
        principalId: "p-x",
        shares: 2,
      }),
    });
    const [notice] = protectedNotices();
    expect(notice).toContain('"Mallory" deleted a folder you shared');
    expect(notice).toContain(
      '"Mallory" <mallory@evil.example> (p-x) deleted the folder "Old" of this account'
    );
    expect(notice).toContain("with 2 Principals, them included");
  });

  test("counts against the day's cap: past it, the day's digest lists it once", async () => {
    const { context, protectedNotices } = alarmContext();
    for (let n = 0; n < MAX_SHARE_ALARMS_PER_DAY; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each run reads the notices the last stored
      await alarm(context, "p-b", n);
    }
    await childAlarm(context, "p-x", 30);
    await childAlarm(context, "p-x", 31);
    await destroyAlarm(context, "p-x", 32);
    await destroyAlarm(context, "p-x", 33);
    const notices = protectedNotices();
    expect(notices).toHaveLength(MAX_SHARE_ALARMS_PER_DAY + 1);
    const digest = notices.find((text) => text.includes("Mallory"));
    // Once a maker of each kind (D10), in words that fit a folder made or deleted as a share made.
    expect(digest).toContain("2 more share changes");
    expect(digest).toContain(
      `More than ${MAX_SHARE_ALARMS_PER_DAY} changes to this account's shares came in a day`
    );
    expect(digest).toContain(
      "If you did not expect any of these, revoke the shares and the credentials behind them."
    );
    expect(digest).toContain('"Trips 30"');
    expect(digest).not.toContain('"Trips 31"');
    expect(digest).toContain('"Old 32"');
    expect(digest).not.toContain('"Old 33"');
  });
});
