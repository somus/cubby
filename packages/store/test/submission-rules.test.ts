// The submission rules JMAP and SMTP share: JMAP's same-Identity MAIL FROM, SMTP's From-picked
// Identity, and the envelope sender both send with.
import type { MailAddress, SenderFields } from "@cubby/model";
import type { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import {
  checkHeaderSenders,
  checkIdentitySendable,
  checkMailFrom,
  checkRecipientCount,
  checkRecipients,
  checkSmtpMailFrom,
  identityForFrom,
  MAX_RECIPIENTS,
  matchesIdentity,
  uniqueRecipients,
} from "../src/submission/submission-rules";

/** The error a refusal carries. */
const failure = <E>(result: Result<unknown, E>): E => {
  if (result.isOk()) {
    throw new Error("expected a refusal");
  }
  return result.error;
};

const box = (email: string): MailAddress => ({ email, name: null });
const senders = (
  from: string | null,
  rest: Partial<Omit<SenderFields, "from">> = {}
): SenderFields => ({
  from: from === null ? null : box(from),
  resentFrom: [],
  resentSender: [],
  sender: [],
  ...rest,
});

describe("matchesIdentity", () => {
  it("takes the address or a +tag of it, without case, and nothing else", () => {
    expect(matchesIdentity("Me@Example.org", "me@example.org")).toBe(true);
    expect(matchesIdentity("me+news@example.org", "me@example.org")).toBe(true);
    expect(matchesIdentity("men@example.org", "me@example.org")).toBe(false);
    expect(matchesIdentity("me@example.net", "me@example.org")).toBe(false);
    expect(matchesIdentity("me@@example.org", "me@example.org")).toBe(false);
  });
});

describe("checkIdentitySendable", () => {
  const account = {
    addresses: ["me@example.org"],
    sendingDomains: ["example.org"],
  };
  it("returns the Domain of an Address still the Account's on a ready Domain", () => {
    expect(checkIdentitySendable("Me@Example.org", account).unwrap()).toBe(
      "example.org"
    );
  });
  it("refuses a moved Address and an unready Domain", () => {
    expect(
      failure(checkIdentitySendable("you@example.org", account)).description
    ).toBe("you@example.org is no longer an Address of this Account");
    expect(
      failure(
        checkIdentitySendable("me@example.org", {
          ...account,
          sendingDomains: [],
        })
      ).description
    ).toBe("example.org is not ready for sending");
  });
});

describe("MAIL FROM", () => {
  it("JMAP: must be the Identity's address or a +tag of it", () => {
    expect(checkMailFrom("me+x@example.org", "me@example.org").isOk()).toBe(
      true
    );
    expect(
      failure(checkMailFrom("support@example.org", "me@example.org"))._tag
    ).toBe("forbiddenMailFrom");
  });
  it("SMTP: any Address the User may send as, or the null reverse path", () => {
    const addresses = ["me@example.org", "support@example.org"];
    expect(checkSmtpMailFrom("support+x@example.org", addresses).isOk()).toBe(
      true
    );
    expect(checkSmtpMailFrom(null, addresses).isOk()).toBe(true);
    expect(
      failure(checkSmtpMailFrom("other@example.org", addresses))._tag
    ).toBe("forbiddenMailFrom");
  });
});

describe("checkHeaderSenders (JMAP: the chosen Identity)", () => {
  const identity = "me@example.org";
  it("returns Sender's mailbox as the envelope sender, else From's", () => {
    expect(
      checkHeaderSenders(senders("me+a@example.org"), identity).unwrap()
    ).toBe("me+a@example.org");
    expect(
      checkHeaderSenders(
        senders("me@example.org", { sender: [box("me+b@example.org")] }),
        identity
      ).unwrap()
    ).toBe("me+b@example.org");
  });
  it.each([
    [
      senders(null),
      "From must be exactly one mailbox: the Identity's address or a +tag subaddress of it",
    ],
    [
      senders("you@example.org"),
      "From must be exactly one mailbox: the Identity's address or a +tag subaddress of it",
    ],
    [
      senders(identity, { sender: [box(identity), box(identity)] }),
      "at most one Sender field is allowed",
    ],
    [
      senders(identity, { sender: [null] }),
      "Sender must be exactly one mailbox: the Identity's address or a +tag subaddress of it",
    ],
    [
      senders(identity, { resentFrom: [box("you@example.org")] }),
      "Resent-From must be exactly one mailbox: the Identity's address or a +tag subaddress of it",
    ],
    [
      senders(identity, { resentSender: [box("you@example.org")] }),
      "Resent-Sender must be exactly one mailbox: the Identity's address or a +tag subaddress of it",
    ],
  ])("refuses %j", (fields, description) => {
    const error = failure(checkHeaderSenders(fields, identity));
    expect([error._tag, error.description]).toEqual([
      "forbiddenFrom",
      description,
    ]);
  });
});

describe("identityForFrom (SMTP: From picks the Identity)", () => {
  const identities = [
    { accountId: "personal", email: "me@example.org", id: "1" },
    { accountId: "shared", email: "support@example.org", id: "2" },
    { accountId: "shared", email: "support+billing@example.org", id: "3" },
  ];
  it("picks the Identity, and so the Account, From names; the envelope sender per B1", () => {
    const picked = identityForFrom(
      senders("support@example.org"),
      identities
    ).unwrap();
    expect([picked.identity.id, picked.identity.accountId]).toEqual([
      "2",
      "shared",
    ]);
    expect(picked.envelopeFrom).toBe("support@example.org");
  });
  it("prefers an exact address to a +tag match", () => {
    expect(
      identityForFrom(
        senders("Support+Billing@example.org"),
        identities
      ).unwrap().identity.id
    ).toBe("3");
    expect(
      identityForFrom(senders("support+other@example.org"), identities).unwrap()
        .identity.id
    ).toBe("2");
  });
  it("takes Sender as the envelope sender, which must match the same Identity", () => {
    expect(
      identityForFrom(
        senders("support@example.org", {
          sender: [box("support+x@example.org")],
        }),
        identities
      ).unwrap().envelopeFrom
    ).toBe("support+x@example.org");
    expect(
      failure(
        identityForFrom(
          senders("support@example.org", { sender: [box("me@example.org")] }),
          identities
        )
      )._tag
    ).toBe("forbiddenFrom");
  });
  it("refuses a From no Identity matches", () => {
    expect(
      failure(identityForFrom(senders("else@example.org"), identities))._tag
    ).toBe("forbiddenFrom");
    expect(identityForFrom(senders(null), identities).isErr()).toBe(true);
  });
});

describe("recipients", () => {
  it("lowercases and drops duplicates, keeping the first", () => {
    expect(
      uniqueRecipients([
        { email: "A@x.org", parameters: { NOTIFY: "NEVER" } },
        { email: "a@X.org", parameters: null },
        { email: "b@x.org", parameters: null },
      ])
    ).toEqual([
      { email: "a@x.org", parameters: { NOTIFY: "NEVER" } },
      { email: "b@x.org", parameters: null },
    ]);
  });
  it("refuses none, and lists the invalid ones", () => {
    expect(failure(checkRecipients([]))._tag).toBe("noRecipients");
    const error = failure(
      checkRecipients([{ email: "a@x.org" }, { email: "bad" }])
    );
    expect(
      error._tag === "invalidRecipients" && error.invalidRecipients
    ).toEqual(["bad"]);
  });
  it("allows at most MAX_RECIPIENTS", () => {
    expect(checkRecipientCount(MAX_RECIPIENTS).isOk()).toBe(true);
    expect(failure(checkRecipientCount(MAX_RECIPIENTS + 1))).toMatchObject({
      maxRecipients: 50,
    });
  });
});
