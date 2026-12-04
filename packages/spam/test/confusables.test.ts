import { describe, expect, it } from "vitest";

import { CONFUSABLES_DATA } from "../src/generated/confusables";
import { CONFUSABLES_VERSION, skeleton } from "../src/index";

describe("generated confusables table", () => {
  it("records the Unicode version it was built from", () => {
    expect(CONFUSABLES_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(CONFUSABLES_DATA.join("").split(" ").length).toBeGreaterThan(1000);
  });

  it("maps common Cyrillic homoglyphs to Latin", () => {
    // а е о р с х у і ј ѕ
    expect(skeleton("аеорсхуіјѕ")).toBe(skeleton("aeopcxyijs"));
    expect(skeleton("pаypal")).toBe(skeleton("paypal"));
  });

  it("maps common Greek homoglyphs to Latin", () => {
    // ο ν α ι
    expect(skeleton("gοοgle")).toBe(skeleton("google"));
    expect(skeleton("ν")).toBe(skeleton("v"));
    expect(skeleton("ΑΒ")).toBe(skeleton("AB"));
  });

  it("folds digit and letter look-alikes such as 1 and l, rn and m", () => {
    expect(skeleton("paypa1")).toBe(skeleton("paypal"));
    expect(skeleton("rnicrosoft")).toBe(skeleton("microsoft"));
  });

  it("keeps distinct letters distinct", () => {
    expect(skeleton("paypal")).not.toBe(skeleton("paypai"));
    expect(skeleton("example")).not.toBe(skeleton("exarnple1"));
  });
});
