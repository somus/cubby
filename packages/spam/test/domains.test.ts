import { describe, expect, it } from "vitest";

import {
  addressDomain,
  asciiDomain,
  registrableDomain,
  sameOrganization,
  unicodeDomain,
} from "../src/domains";
import { decodeLabel, encodeLabel } from "../src/punycode";

describe("domains", () => {
  it("round-trips IDN labels through Punycode", () => {
    expect(asciiDomain("Bücher.DE.")).toBe("xn--bcher-kva.de");
    expect(unicodeDomain("xn--bcher-kva.de")).toBe("bücher.de");
    expect(asciiDomain("pаypal.com")).toBe("xn--pypal-4ve.com");
    expect(unicodeDomain("xn--pypal-4ve.com")).toBe("pаypal.com");
    expect(unicodeDomain("xn--fiqs8s")).toBe("中国");
    expect(asciiDomain("中国")).toBe("xn--fiqs8s");
  });

  it("applies NFKC and ideographic full stops before Punycode (UTS #46)", () => {
    expect(asciiDomain("ｅｘａｍｐｌｅ。ｃｏｍ")).toBe("example.com");
    expect(asciiDomain("EXAMPLE．COM")).toBe("example.com");
    expect(asciiDomain("bücher｡de")).toBe("xn--bcher-kva.de");
    expect(asciiDomain("bu\u0308cher.de")).toBe("xn--bcher-kva.de");
    expect(unicodeDomain("ｐａｙｐａｌ。com")).toBe("paypal.com");
    expect(registrableDomain("mail．example。co。uk")).toBe("example.co.uk");
  });

  it("decodes a label whose only delimiter leads", () => {
    expect(decodeLabel("-fiqs8s")).toBe("中国");
    expect(decodeLabel("fiqs8s")).toBe("中国");
    expect(decodeLabel(`-${encodeLabel("中国")}`)).toBe("中国");
  });

  it("leaves invalid Punycode as it was", () => {
    expect(unicodeDomain("xn--!!.com")).toBe("xn--!!.com");
  });

  it("finds registrable domains under the Public Suffix List", () => {
    expect(registrableDomain("a.b.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("co.uk")).toBeNull();
    expect(registrableDomain("foo.notatld")).toBeNull();
    expect(registrableDomain("192.0.2.1")).toBeNull();
    expect(sameOrganization("mail.example.com", "example.com")).toBe(true);
    expect(sameOrganization("example.com", "example.org")).toBe(false);
  });

  it("splits addresses", () => {
    expect(addressDomain("A@Mail.Example.COM")).toBe("mail.example.com");
    expect(addressDomain("nobody")).toBeNull();
  });
});
