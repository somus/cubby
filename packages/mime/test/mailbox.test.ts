import { describe, expect, it } from "vitest";

import { parseMailbox } from "../src/index";

describe("parseMailbox", () => {
  it.each([
    ["me@example.org", "me@example.org", null],
    ["Me <me@example.org>", "me@example.org", "Me"],
    ["<me@example.org>", "me@example.org", null],
    ['"Me, Myself" <me+tag@example.org>', "me+tag@example.org", "Me, Myself"],
    ["J. Smith <me@example.org>", "me@example.org", "J. Smith"],
    ["=?utf-8?B?SsO2cmc=?= <me@example.org>", "me@example.org", "Jörg"],
    ["=?utf-8?Q?J=C3=B6rg?= (work) <me@example.org>", "me@example.org", "Jörg"],
    ["me@example.org (comment)", "me@example.org", null],
    ["Jörg <me@example.org>", "me@example.org", "Jörg"],
    ['"quoted"@example.org', '"quoted"@example.org', null],
    ["me@[192.0.2.1]", "me@[192.0.2.1]", null],
  ])("accepts %s", (value, email, name) => {
    expect(parseMailbox(value)).toEqual({ email, name });
  });

  it.each([
    "<me@example.org> <ceo@example.org>",
    "me@example.org ceo@example.org",
    "me@example.org, ceo@example.org",
    "team: me@example.org;",
    "team:;",
    "Me <me@example.org> trailing",
    "Me <me@example.org",
    "me",
    "",
    "me@",
    "@example.org",
    "me..x@example.org",
    "Me (unterminated <me@example.org>",
    "Me <me@example.org>, ",
  ])("rejects %j", (value) => {
    expect(parseMailbox(value)).toBeNull();
  });
});
