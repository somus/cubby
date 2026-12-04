import { describe, expect, it } from "vitest";

import { LIMITS } from "../src/index";
import { encodeUrl, parseMailto } from "../src/notify";
import { actionsOf, compileError, runScript } from "./helpers";

const notified = (source: string, options = {}) =>
  actionsOf(runScript(source, options)).filter(
    (action) => (action as { type: string }).type === "notify"
  );

describe("mailto URIs (RFC 6068, RFC 5436 §2.1)", () => {
  it("reads recipients from the path, to and cc, deduplicated without case", () => {
    expect(
      parseMailto("mailto:a@example.com?cc=A@Example.com&to=b%40example.com")
    ).toEqual({
      body: null,
      recipients: ["a@example.com", "b@example.com"],
      subject: null,
    });
  });

  it("percent-decodes the subject and body as UTF-8, the first of each", () => {
    expect(
      parseMailto(
        "MAILTO:a@example.com?subject=caf%C3%A9%20time&body=line%0D%0Atwo&subject=later"
      )
    ).toEqual({
      body: "line\r\ntwo",
      recipients: ["a@example.com"],
      subject: "café time",
    });
  });

  it("ignores from, bcc, auto-submitted and every other field", () => {
    expect(
      parseMailto(
        "mailto:a@example.com?from=evil@example.net&bcc=hidden@example.net&auto-submitted=no&received=x&message-id=y&date=z&x-other=1"
      )
    ).toEqual({ body: null, recipients: ["a@example.com"], subject: null });
  });

  it.each([
    ["another scheme", "xmpp:a@example.com"],
    ["no recipient", "mailto:?subject=x"],
    [
      `more than ${LIMITS.maxNotifyRecipients} recipients`,
      "mailto:a@example.com,b@example.com,c@example.com",
    ],
    ["a display name", "mailto:Al%20%3Ca@example.com%3E"],
    ["a line break in an address", "mailto:a@example.com%0D%0ABcc:x@y.z"],
    ["a malformed escape", "mailto:a@example.com?subject=%zz"],
    ["a decoded control character", "mailto:a%01b@example.com"],
    ["a decoded DEL", "mailto:a@example.com%7F"],
    ["a decoded NUL in a to field", "mailto:?to=a%00@example.com"],
    ["a decoded non-ASCII address", "mailto:caf%C3%A9@example.com"],
    ["a raw non-ASCII character", "mailto:a@example.com?subject=café"],
  ])("refuses %s", (_name, uri) => {
    expect(parseMailto(uri)).toBeNull();
  });

  it("encodes every octet outside the unreserved set (RFC 5435 §6)", () => {
    expect(encodeUrl("Safe body&evil=evilbody")).toBe(
      "Safe%20body%26evil%3Devilbody"
    );
    expect(encodeUrl("a-b._~é\r\n!*")).toBe("a-b._~%C3%A9%0D%0A%21%2A");
  });
});

describe("notify (RFC 5435)", () => {
  // RFC 5435 §9's first example, with a stop after the urgent notification.
  const RFC_EXAMPLE = `require ["enotify", "fileinto", "variables"];
if header :contains "from" "coyote" {
  notify :importance "1" :message "This is probably very important" "mailto:alm@example.com";
  stop;
}`;

  it("runs the RFC example and keeps the message", () => {
    const result = runScript(RFC_EXAMPLE);
    expect(result.implicitKeep).toBe(true);
    expect(actionsOf(result)).toEqual([
      {
        body: null,
        from: null,
        importance: "1",
        message: "This is probably very important",
        recipients: ["alm@example.com"],
        subject: null,
        type: "notify",
      },
    ]);
  });

  it("expands :message from match variables, the message's own text", () => {
    const [action] = notified(
      `require ["enotify", "variables"];
if header :matches "Subject" "*" { set "subject" "\${1}"; }
notify :importance "3" :message "[SIEVE] \${subject}" "mailto:alm@example.com?subject=ignored";`
    );
    expect(action).toMatchObject({
      importance: "3",
      message: "[SIEVE] [acme-users] [fwd] version 1.0 is out",
      subject: "ignored",
    });
  });

  it("sends at most one notification a run and drops a later one with a warning", () => {
    const result = runScript(
      'require "enotify"; notify "mailto:a@example.com"; notify "mailto:b@example.com";'
    );
    expect(
      actionsOf(result).map((a) => (a as { recipients: string[] }).recipients)
    ).toEqual([["a@example.com"]]);
    expect(result.warnings.map((w) => w.message)).toEqual([
      "a run sends at most 1 notification; this one was dropped",
    ]);
  });

  it("aborts the run on another scheme, keeping the message", () => {
    const result = runScript(
      'require ["enotify", "fileinto"]; fileinto "Lists"; notify "xmpp:romeo@example.net";'
    );
    expect(result.aborted).toBe(true);
    expect(result.actions).toEqual([]);
    expect(result.implicitKeep).toBe(true);
  });

  it.each([
    ["3 recipients", "mailto:a@example.com,b@example.com,c@example.com"],
    ["a bad escape", "mailto:a@example.com?subject=%zz"],
    ["an address that is not plain", "mailto:Al%20%3Ca@example.com%3E"],
    ["no recipient", "mailto:?subject=hi"],
  ])("refuses a mailto URI with %s when the script is saved", (_name, uri) => {
    expect(compileError(`require "enotify"; notify "${uri}";`)).toEqual({
      column: 27,
      description:
        "the mailto URI needs 1 to 2 plain addresses and valid escapes",
      line: 1,
    });
  });

  it("ignores a :from that is not an address, and takes the address of one with a name", () => {
    const [ignored] = notified(
      `require ["enotify", "variables"]; set "f" "not an address"; notify :from "\${f}" "mailto:a@example.com";`
    );
    expect(ignored).toMatchObject({ from: null });
    const [named] = notified(
      'require "enotify"; notify :from "Me <Me@Example.org>" "mailto:a@example.com";'
    );
    expect(named).toMatchObject({ from: "Me@Example.org" });
  });

  it("refuses a method with variables, a bad :importance and a missing require", () => {
    expect(
      compileError(
        `require ["enotify", "variables"]; set "to" "x@example.com"; notify "mailto:\${to}";`
      ).description
    ).toBe("the notification method must be a constant");
    expect(
      compileError('require "enotify"; notify :importance "4" "mailto:a@b.c";')
        .description
    ).toContain(":importance must be");
    expect(compileError('notify "mailto:a@b.c";').description).toContain(
      'requires "enotify"'
    );
    expect(
      compileError('require "variables"; set :encodeurl "a" "b";').description
    ).toContain('requires "enotify"');
  });

  it("applies :encodeurl at precedence 15, after :lower and before :length", () => {
    const result = runScript(
      `require ["enotify", "variables"];
set :length :encodeurl "n" "a b";
set :encodeurl :upper "u" "a b";
if allof (string "\${n}" "5", string "\${u}" "A%20B") { discard; }`
    );
    expect(result.implicitKeep).toBe(false);
  });
});

const holds = (test: string): boolean =>
  !runScript(
    `require ["enotify", "variables", "relational"]; if ${test} { discard; }`
  ).implicitKeep;

/** The steps a run spends checking a mailto URI with a body of `length` characters. */
const validationSteps = (length: number): number =>
  runScript(
    `require ["enotify", "variables"]; set "u" "mailto:a@example.com?body=${"x".repeat(length)}"; if valid_notify_method "\${u}" { keep; }`
  ).steps;

describe("valid_notify_method and notify_method_capability", () => {
  it("valid_notify_method holds only when every URI is one notify sends to", () => {
    expect(holds('valid_notify_method "mailto:a@example.com"')).toBe(true);
    expect(
      holds(
        'valid_notify_method ["mailto:a@example.com", "xmpp:b@example.com"]'
      )
    ).toBe(false);
    expect(holds('valid_notify_method "mailto:"')).toBe(false);
  });

  it("charges a step per 4 KiB of a URI it reads", () => {
    expect(validationSteps(8192) - validationSteps(0)).toBe(2);
  });

  it('answers "maybe" for online, and nothing for another capability or URI', () => {
    expect(
      holds('notify_method_capability "mailto:a@example.com" "Online" "maybe"')
    ).toBe(true);
    expect(
      holds('notify_method_capability "mailto:a@example.com" "online" "yes"')
    ).toBe(false);
    expect(
      holds(
        'notify_method_capability :count "eq" "xmpp:a@example.com" "online" "0"'
      )
    ).toBe(true);
    expect(
      holds(
        'notify_method_capability :count "eq" "mailto:a@example.com" "other" "0"'
      )
    ).toBe(true);
  });
});
