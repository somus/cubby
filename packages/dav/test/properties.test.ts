import { describe, expect, it } from "vitest";

import { NS, PROPERTIES, clark, propertyOf } from "../src/index";
import type { ResourceKind } from "../src/index";

const kinds = Object.keys(PROPERTIES) as ResourceKind[];

const settable = (kind: ResourceKind): string[] =>
  PROPERTIES[kind].filter((p) => p.access === "settable").map(clark);

describe("the property registry", () => {
  it("lists each name once per kind, with resourcetype on every kind", () => {
    for (const kind of kinds) {
      const names = PROPERTIES[kind].map(clark);
      expect(new Set(names).size, kind).toBe(names.length);
      expect(
        propertyOf(kind, { name: "resourcetype", ns: NS.dav }),
        kind
      ).toBeDefined();
    }
  });

  it("never offers a 404 property to allprop or to a PROPPATCH", () => {
    for (const kind of kinds) {
      for (const p of PROPERTIES[kind]) {
        if (p.answer === "notFound") {
          expect(p, `${kind} ${clark(p)}`).toMatchObject({
            access: "protected",
            allprop: false,
          });
        }
      }
    }
  });

  it("lets a PROPPATCH set what Apple's apps change", () => {
    expect(settable("calendar")).toEqual([
      "{DAV:}displayname",
      `{${NS.caldav}}calendar-description`,
      `{${NS.caldav}}calendar-timezone`,
      `{${NS.apple}}calendar-color`,
      `{${NS.apple}}calendar-order`,
    ]);
    expect(settable("addressbook")).toEqual([
      "{DAV:}displayname",
      `{${NS.carddav}}addressbook-description`,
    ]);
    expect(settable("principal")).toEqual([`{${NS.cs}}me-card`]);
    expect(
      propertyOf("calendar", {
        name: "supported-calendar-component-set",
        ns: NS.caldav,
      })?.access
    ).toBe("settableOnCreate");
  });

  it("answers iOS's scheduling properties on a principal without failing", () => {
    for (const [ns, name, answer] of [
      [NS.caldav, "calendar-user-address-set", "value"],
      [NS.caldav, "calendar-user-type", "value"],
      [NS.caldav, "schedule-inbox-URL", "value"],
      [NS.caldav, "schedule-outbox-URL", "value"],
      [NS.cs, "calendar-proxy-write-for", "empty"],
    ] as const) {
      expect(propertyOf("principal", { name, ns })?.answer, name).toBe(answer);
    }
    expect(
      propertyOf("principal", { name: "getctag", ns: NS.cs })
    ).toBeUndefined();
  });
});
