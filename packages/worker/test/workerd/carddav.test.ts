/// <reference types="@cloudflare/vitest-plugin/types" />
// CardDAV through the real Worker, Directory and Account (ADR 0061), as transcripts of what Apple's
// apps send: macOS Contacts' discovery (the well-known redirect, the root, the principal, OPTIONS,
// the home at Depth 1 with getctag, a first sync-collection and a multiget), a new card PUT at
// the client's own name, an update with If-Match, a delete, the sync that reports it under the
// client's name, and iOS's expand-property of the principal; then the gate's refusals: a
// read-only app password's writes, and a scope without the Personal Account.
import { DirectoryStore, newAppPassword } from "@cubby/directory";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import type { Directory } from "../../src/directory/directory-do";
import type { Env } from "../../src/env";
import { forgetCredentials } from "../../src/http/auth";
import worker from "../../src/index";

const bindings = env as unknown as Env;
bindings.INTERNAL_MARKER = "carddav-marker";

interface Login {
  accountId: string;
  userId: string;
  address: string;
  secret: string;
}

const PLACED = { at: 1, colo: "MRS", continent: "EU", via: "jmap" } as const;

const inDirectory = <T>(
  seed: (store: DirectoryStore) => T | Promise<T>
): Promise<T> =>
  runInDurableObject(
    bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("directory")),
    (object: Directory, state) => {
      (object as unknown as { env: Env }).env.INTERNAL_MARKER =
        bindings.INTERNAL_MARKER;
      return seed(new DirectoryStore(durableObjectDb(state.storage)));
    }
  );

const user = (local: string): Promise<Login> =>
  inDirectory(async (store) => {
    const address = `${local}@example.com`;
    const created = store
      .createUser({ address, displayName: `${local} Lovelace` })
      .unwrap();
    store.recordPlacement(created.account.id, PLACED).unwrap();
    const password = await newAppPassword();
    store
      .createAppPassword(created.user.id, "contacts", password.hash)
      .unwrap();
    return {
      accountId: created.account.id,
      address,
      secret: password.secret,
      userId: created.user.id,
    };
  });

const scoped = (
  login: Login,
  scope: {
    accountIds: string[] | null;
    readOnly: boolean;
    allow?: string[];
  }
): Promise<Login> =>
  inDirectory(async (store) => {
    const password = await newAppPassword();
    store
      .createAppPassword(login.userId, "scoped", password.hash, scope)
      .unwrap();
    return { ...login, secret: password.secret };
  });

const inAccount = <T>(accountId: string, run: (store: AccountStore) => T) =>
  runInDurableObject(
    bindings.ACCOUNT.get(
      bindings.ACCOUNT.idFromName(accountId)
    ) as DurableObjectStub<Account>,
    (_instance: Account, state) =>
      run(new AccountStore(durableObjectDb(state.storage)))
  );

/** What Apple's apps send on every request after the 401: Basic with the address. */
const basic = (login: Login) =>
  `Basic ${btoa(`${login.address}:${login.secret}`)}`;

const request = async (
  login: Login | null,
  method: string,
  path: string,
  init: { body?: string; headers?: Record<string, string> } = {}
): Promise<Response> => {
  forgetCredentials(bindings);
  const execution = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://mail.example.com${path}`, {
      method,
      redirect: "manual",
      ...(init.body === undefined ? {} : { body: init.body }),
      headers: {
        "user-agent": "macOS/26.1 (25B78) AddressBookCore/2717.1.1",
        ...(login ? { authorization: basic(login) } : {}),
        ...(init.body === undefined
          ? {}
          : { "content-type": "text/xml; charset=utf-8" }),
        ...init.headers,
      },
    }),
    bindings,
    execution
  );
  await waitOnExecutionContext(execution);
  return response;
};

const statusOf = async (...args: Parameters<typeof request>) => {
  const response = await request(...args);
  return response.status;
};

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** The text of each `<D:tag>` in a body, in order. */
const all = (body: string, tag: string): string[] =>
  [...body.matchAll(new RegExp(`<${tag}>(?<text>[^<]*)</${tag}>`, "gu"))].map(
    (m) => m.groups?.text ?? ""
  );

/** The `D:response` blocks of a multistatus, by href. */
const responses = (body: string): Map<string, string> =>
  new Map(
    [...body.matchAll(/<D:response>(?<block>.*?)<\/D:response>/gsu)].map(
      (m) => [
        /<D:href>(?<href>[^<]*)<\/D:href>/u.exec(m.groups?.block ?? "")?.groups
          ?.href ?? "",
        m.groups?.block ?? "",
      ]
    )
  );

const appleCard = (uid: string, name: string, phone: string) =>
  [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "PRODID:-//Apple Inc.//macOS 26.1//EN",
    `N:${name};Ada;;;`,
    `FN:Ada ${name}`,
    "ORG:Analytical Engines;",
    `item1.TEL;type=pref:${phone}`,
    "item1.X-ABLabel:_$!<Mobile>!$_",
    "EMAIL;type=INTERNET;type=HOME;type=pref:ada@example.org",
    "REV:2026-12-02T09:00:00Z",
    `UID:${uid}`,
    "END:VCARD",
    "",
  ].join("\r\n");

let ada: Login;
let principal: string;
let home: string;
let book: string;

beforeAll(async () => {
  await inDirectory((store) => {
    const { id } = store.addDomain("example.com", "zone-example").unwrap();
    for (const status of ["routing", "routed"] as const) {
      store.recordDomainStep(id, { name: status, status }).unwrap();
    }
  });
  ada = await user("ada");
  principal = `/dav/principals/${ada.accountId}/`;
  home = `/dav/${ada.accountId}/addressbooks/`;
});

describe("macOS Contacts", () => {
  let token = "";
  let created = "";

  test("discovers the account: well-known, root, principal, OPTIONS, then the home at Depth 1", async () => {
    // Unauthenticated, as Contacts first asks it.
    const wellKnown = await request(null, "PROPFIND", "/.well-known/carddav", {
      headers: { depth: "0" },
    });
    expect(wellKnown.status).toBe(301);
    expect(wellKnown.headers.get("location")).toMatch(/\/dav\/$/u);

    // Without credentials the root is a Basic challenge, as is OPTIONS (ADR 0061).
    for (const method of ["PROPFIND", "OPTIONS"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another, as a client sends them
      const challenge = await request(null, method, "/dav/");
      expect(challenge.status).toBe(401);
      expect(challenge.headers.get("www-authenticate")).toContain("Basic");
    }

    const root = await request(ada, "PROPFIND", "/dav/", {
      body: `${XML}<A:propfind xmlns:A="DAV:"><A:prop><A:current-user-principal/><A:principal-URL/><A:resourcetype/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(root.status).toBe(207);
    expect(root.headers.get("dav")).toBe(
      "1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook"
    );
    const rootBody = await root.text();
    expect(rootBody).toContain(
      `<D:current-user-principal><D:href>${principal}</D:href></D:current-user-principal>`
    );
    // principal-URL is not the root's: a 404 in its propstat, never a failed PROPFIND.
    expect(rootBody).toMatch(/<D:principal-URL\/>.*404 Not Found/su);

    const principalProps = await request(ada, "PROPFIND", principal, {
      body: `${XML}<A:propfind xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:carddav" xmlns:C="http://calendarserver.org/ns/"><A:prop><B:addressbook-home-set/><C:me-card/><A:displayname/><A:principal-collection-set/><A:principal-URL/><A:resource-id/><A:supported-report-set/><C:email-address-set/><A:current-user-privilege-set/><B:principal-address/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(principalProps.status).toBe(207);
    const principalBody = await principalProps.text();
    expect(principalBody).toContain(
      `<CR:addressbook-home-set><D:href>${home}</D:href></CR:addressbook-home-set>`
    );
    expect(principalBody).toContain(
      "<D:displayname>ada Lovelace</D:displayname>"
    );
    expect(principalBody).toContain(
      `<D:principal-URL><D:href>${principal}</D:href></D:principal-URL>`
    );
    expect(principalBody).toContain(
      "<D:privilege><D:write-properties/></D:privilege>"
    );
    // No me-card yet, and the iOS-only properties: 404 in the propstat.
    expect(principalBody).toMatch(
      /<D:prop>[^]*<CS:me-card\/>[^]*<CS:email-address-set\/>[^]*<\/D:prop><D:status>HTTP\/1.1 404 Not Found/u
    );

    const options = await request(ada, "OPTIONS", principal);
    expect(options.status).toBe(200);
    expect(options.headers.get("dav")).toBe(
      "1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook"
    );
    expect(options.headers.get("allow")).toContain("PROPFIND");

    const homeProps = await request(ada, "PROPFIND", home, {
      body: `${XML}<A:propfind xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:carddav" xmlns:C="http://calendarserver.org/ns/" xmlns:D="http://me.com/_namespace/"><A:prop><A:add-member/><B:addressbook-description/><A:current-user-privilege-set/><A:displayname/><C:getctag/><B:max-image-size/><B:max-resource-size/><C:me-card/><A:owner/><C:push-transports/><C:pushkey/><A:quota-available-bytes/><A:quota-used-bytes/><A:resource-id/><A:resourcetype/><A:supported-report-set/><A:sync-token/><B:supported-address-data/></A:prop></A:propfind>`,
      headers: { depth: "1" },
    });
    expect(homeProps.status).toBe(207);
    expect(homeProps.headers.get("dav")).toBe(
      "1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook"
    );
    const homeBody = await homeProps.text();
    const listed = responses(homeBody);
    expect([...listed.keys()][0]).toBe(home);
    const books = [...listed.keys()].slice(1);
    expect(books).toHaveLength(1);
    book = books[0] ?? "";
    expect(book).toMatch(new RegExp(`^${home}[^/]+/$`, "u"));
    const bookBody = listed.get(book) ?? "";
    expect(bookBody).toContain(
      "<D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>"
    );
    expect(bookBody).toContain("<D:displayname>Contacts</D:displayname>");
    expect(bookBody).toMatch(/<CS:getctag>[^<]+<\/CS:getctag>/u);
    expect(bookBody).toMatch(/<D:sync-token>https:[^<]+<\/D:sync-token>/u);
    expect(bookBody).toContain(
      "<CR:max-resource-size>1048576</CR:max-resource-size>"
    );
    expect(bookBody).toContain(
      '<CR:address-data-type content-type="text/vcard" version="3.0"/><CR:address-data-type content-type="text/vcard" version="4.0"/>'
    );
    expect(bookBody).toContain(
      "<D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report>"
    );
    expect(bookBody).toContain("<D:privilege><D:bind/></D:privilege>");
  });

  test("a first sync-collection lists the cards JMAP made by id, and a multiget reads them as vCard 3.0", async () => {
    const id = await inAccount(ada.accountId, (store) => {
      const bookId = String(store.listAddressBooks()[0]?.id);
      return store
        .createCard({
          addressBookIds: [bookId],
          card: {
            "@type": "Card",
            name: { full: "Charles Babbage" },
            uid: "urn:uuid:babbage",
            version: "1.0",
          } as never,
        })
        .unwrap().id;
    });
    const sync = await request(ada, "REPORT", book, {
      body: `${XML}<A:sync-collection xmlns:A="DAV:"><A:sync-token/><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`,
      headers: { depth: "0" },
    });
    expect(sync.status).toBe(207);
    const syncBody = await sync.text();
    const href = `${book}${id}.vcf`;
    expect([...responses(syncBody).keys()]).toEqual([href]);
    expect(syncBody).toMatch(/<D:getetag>"\d+"<\/D:getetag>/u);
    [token = ""] = all(syncBody, "D:sync-token");
    expect(token).toMatch(/^https:/u);

    const multiget = await request(ada, "REPORT", book, {
      body: `${XML}<B:addressbook-multiget xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:carddav"><A:prop><A:getetag/><B:address-data/></A:prop><A:href>${href}</A:href><A:href>${book}gone.vcf</A:href></B:addressbook-multiget>`,
      headers: { depth: "0" },
    });
    expect(multiget.status).toBe(207);
    const got = responses(await multiget.text());
    expect(got.get(href)).toMatch(
      /<CR:address-data>BEGIN:VCARD&#13;\nVERSION:3.0&#13;\n[^]*FN:Charles Babbage/u
    );
    expect(got.get(`${book}gone.vcf`)).toContain("404 Not Found");
  });

  test("PUT of a new card at Contacts' own name, an update with If-Match, a delete, and the sync that reports it", async () => {
    created = `${book}7F3C2C1E-0B8A-4C55-9A0E-5D3E2F1A9B10.vcf`;
    const card = appleCard(
      "7F3C2C1E-0B8A-4C55-9A0E-5D3E2F1A9B10",
      "King",
      "+44 20 7946 0000"
    );
    const put = await request(ada, "PUT", created, {
      body: card,
      headers: { "content-type": "text/vcard", "if-none-match": "*" },
    });
    expect(put.status).toBe(201);
    // The stored form is not these bytes: no ETag, so Contacts fetches it (ADR 0061).
    expect(put.headers.get("etag")).toBeNull();
    // The same name again with If-None-Match is a 412.
    expect(
      await statusOf(ada, "PUT", created, {
        body: card,
        headers: { "content-type": "text/vcard", "if-none-match": "*" },
      })
    ).toBe(412);

    const fetched = await request(ada, "GET", created);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toBe(
      "text/vcard; charset=utf-8"
    );
    const etag = fetched.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"\d+"$/u);
    const text = await fetched.text();
    expect(text).toContain("VERSION:3.0\r\n");
    expect(text).toContain("FN:Ada King\r\n");
    expect(text).toContain("_$!<Mobile>!$_");
    const head = await request(ada, "HEAD", created);
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(etag);
    const v4 = await request(ada, "GET", created, {
      headers: { accept: "text/vcard; version=4.0" },
    });
    expect(await v4.text()).toContain("VERSION:4.0\r\n");

    const updated = appleCard(
      "7F3C2C1E-0B8A-4C55-9A0E-5D3E2F1A9B10",
      "King",
      "+44 20 7946 0001"
    );
    expect(
      await statusOf(ada, "PUT", created, {
        body: updated,
        headers: { "content-type": "text/vcard", "if-match": '"1"' },
      })
    ).toBe(412);
    const update = await request(ada, "PUT", created, {
      body: updated,
      headers: { "content-type": "text/vcard", "if-match": etag },
    });
    expect(update.status).toBe(204);
    const after = await request(ada, "GET", created);
    expect(await after.text()).toContain("+44 20 7946 0001");
    const newEtag = after.headers.get("etag") ?? "";
    expect(newEtag).not.toBe(etag);

    // Another resource with the same UID names the one that holds it.
    const conflict = await request(ada, "PUT", `${book}copy.vcf`, {
      body: updated,
      headers: { "content-type": "text/vcard", "if-none-match": "*" },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain(
      `<CR:no-uid-conflict><D:href>${created}</D:href></CR:no-uid-conflict>`
    );
    const bad = await request(ada, "PUT", `${book}bad.vcf`, {
      body: "BEGIN:VCARD\r\nnot a content line\r\nEND:VCARD\r\n",
      headers: { "content-type": "text/vcard" },
    });
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain("<CR:valid-address-data/>");
    const huge = await request(ada, "PUT", `${book}huge.vcf`, {
      body: `${"x".repeat(1024 * 1024)}y`,
      headers: { "content-type": "text/vcard" },
    });
    expect(huge.status).toBe(403);
    expect(await huge.text()).toContain("<CR:max-resource-size/>");

    expect(
      await statusOf(ada, "DELETE", created, { headers: { "if-match": etag } })
    ).toBe(412);
    expect(
      await statusOf(ada, "DELETE", created, {
        headers: { "if-match": newEtag },
      })
    ).toBe(204);
    expect(await statusOf(ada, "GET", created)).toBe(404);
    // A missing resource is 404 before any precondition (RFC 9110 §13.2.1).
    expect(
      await statusOf(ada, "DELETE", created, {
        headers: { "if-match": newEtag },
      })
    ).toBe(404);

    const sync = await request(ada, "REPORT", book, {
      body: `${XML}<A:sync-collection xmlns:A="DAV:"><A:sync-token>${token}</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`,
    });
    expect(sync.status).toBe(207);
    const synced = responses(await sync.text());
    expect(synced.get(created)).toContain(
      "<D:status>HTTP/1.1 404 Not Found</D:status>"
    );
  });

  test("the me-card is set by PROPPATCH on the principal, and a book renamed; anything else is 403 with the rest 424", async () => {
    const me = `${book}me.vcf`;
    expect(
      await statusOf(ada, "PUT", me, {
        body: appleCard("me-uid", "Lovelace", "+44 1"),
        headers: { "content-type": "text/vcard" },
      })
    ).toBe(201);
    const set = await request(ada, "PROPPATCH", principal, {
      body: `${XML}<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><C:me-card xmlns:C="http://calendarserver.org/ns/"><A:href>${me}</A:href></C:me-card></A:prop></A:set></A:propertyupdate>`,
    });
    expect(set.status).toBe(207);
    expect(await set.text()).toContain("200 OK");
    const read = await request(ada, "PROPFIND", principal, {
      body: `${XML}<A:propfind xmlns:A="DAV:"><A:prop><C:me-card xmlns:C="http://calendarserver.org/ns/"/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(await read.text()).toContain(
      `<CS:me-card><D:href>${me}</D:href></CS:me-card>`
    );

    const rename = await request(ada, "PROPPATCH", book, {
      body: `${XML}<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><A:displayname>Address Book</A:displayname></A:prop></A:set></A:propertyupdate>`,
    });
    expect(await rename.text()).toContain("200 OK");
    const mixed = await request(ada, "PROPPATCH", book, {
      body: `${XML}<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><A:displayname>Never</A:displayname><A:getctag/><X:color xmlns:X="urn:x">red</X:color></A:prop></A:set></A:propertyupdate>`,
    });
    const mixedBody = await mixed.text();
    expect(mixedBody).toContain("424 Failed Dependency");
    expect(mixedBody).toContain("403 Forbidden");
    const names = await request(ada, "PROPFIND", book, {
      body: `${XML}<A:propfind xmlns:A="DAV:"><A:prop><A:displayname/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(await names.text()).toContain(
      "<D:displayname>Address Book</D:displayname>"
    );
  });

  test("a query, a collection without its slash, finite depth, and the methods CardDAV does not take", async () => {
    const query = await request(ada, "REPORT", book.slice(0, -1), {
      body: `${XML}<B:addressbook-query xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:carddav"><A:prop><A:getetag/></A:prop><B:filter><B:prop-filter name="FN"><B:text-match match-type="starts-with">charles</B:text-match></B:prop-filter></B:filter></B:addressbook-query>`,
      headers: { depth: "1" },
    });
    expect(query.status).toBe(207);
    const matched = [...responses(await query.text()).keys()];
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatch(/\d+\.vcf$/u);

    const infinite = await request(ada, "PROPFIND", book, {
      headers: { depth: "infinity" },
    });
    expect(infinite.status).toBe(403);
    expect(await infinite.text()).toContain("<D:propfind-finite-depth/>");
    expect(await statusOf(ada, "MKCOL", `${home}new/`)).toBe(403);
    expect(await statusOf(ada, "DELETE", book)).toBe(403);
    const move = await request(ada, "MOVE", `${book}me.vcf`);
    expect(move.status).toBe(405);
    expect(move.headers.get("allow")).toContain("REPORT");
    expect(
      await statusOf(ada, "PROPFIND", `/dav/someone-else/addressbooks/`, {
        headers: { depth: "0" },
      })
    ).toBe(404);
    const malformed = await request(ada, "PROPFIND", book, {
      body: "<A:propfind xmlns:A='DAV:'>",
      headers: { depth: "0" },
    });
    expect(malformed.status).toBe(400);
  });
});

test("iOS expands the principal's proxy sets and its principal-URL", async () => {
  const expanded = await request(ada, "REPORT", principal, {
    body: `${XML}<A:expand-property xmlns:A="DAV:"><A:property name="calendar-proxy-write-for" namespace="http://calendarserver.org/ns/"><A:property name="displayname" namespace="DAV:"/><A:property name="principal-URL" namespace="DAV:"/><A:property name="calendar-user-address-set" namespace="urn:ietf:params:xml:ns:caldav"/></A:property><A:property name="calendar-proxy-read-for" namespace="http://calendarserver.org/ns/"><A:property name="displayname" namespace="DAV:"/></A:property><A:property name="principal-URL"><A:property name="displayname"/><A:property name="addressbook-home-set" namespace="urn:ietf:params:xml:ns:carddav"/></A:property></A:expand-property>`,
    headers: { depth: "0" },
  });
  expect(expanded.status).toBe(207);
  const body = await expanded.text();
  expect(body).toContain("<CS:calendar-proxy-write-for/>");
  expect(body).toContain("<CS:calendar-proxy-read-for/>");
  expect(body).toContain(
    `<D:principal-URL><D:response><D:href>${principal}</D:href><D:propstat><D:prop><D:displayname>ada Lovelace</D:displayname><CR:addressbook-home-set><D:href>${home}</D:href></CR:addressbook-home-set></D:prop>`
  );
});

describe("the gate", () => {
  test("a read-only app password reads, sees read alone in its privileges, and is refused every write with need-privileges", async () => {
    const reader = await scoped(ada, { accountIds: null, readOnly: true });
    const props = await request(reader, "PROPFIND", book, {
      body: `${XML}<A:propfind xmlns:A="DAV:"><A:prop><A:current-user-privilege-set/></A:prop></A:propfind>`,
      headers: { depth: "0" },
    });
    expect(props.status).toBe(207);
    expect(await props.text()).toContain(
      "<D:current-user-privilege-set><D:privilege><D:read/></D:privilege><D:privilege><D:read-current-user-privilege-set/></D:privilege></D:current-user-privilege-set>"
    );
    for (const [method, body] of [
      ["PUT", appleCard("ro", "Reader", "+1")],
      ["DELETE", undefined],
      [
        "PROPPATCH",
        `${XML}<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><A:displayname>x</A:displayname></A:prop></A:set></A:propertyupdate>`,
      ],
      ["MKCOL", undefined],
      ["MOVE", undefined],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another, as a client sends them
      const refused = await request(
        reader,
        method,
        `${book}me.vcf`,
        body === undefined ? {} : { body }
      );
      expect(refused.status, method).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- the body of the request just answered
      expect(await refused.text(), method).toContain("<D:need-privileges>");
    }
    expect(await statusOf(ada, "GET", `${book}me.vcf`)).toBe(200);
  });

  test("a restricted app password writes cards only with contacts:write, and its privileges say so", async () => {
    const privilegesOf = async (login: Login) => {
      const props = await request(login, "PROPFIND", book, {
        body: `${XML}<A:propfind xmlns:A="DAV:"><A:prop><A:current-user-privilege-set/></A:prop></A:propfind>`,
        headers: { depth: "0" },
      });
      return await props.text();
    };
    const writer = await scoped(ada, {
      accountIds: null,
      allow: ["contacts:write", "read"],
      readOnly: false,
    });
    expect(await privilegesOf(writer)).toContain("<D:write-content/>");
    const put = await request(writer, "PUT", `${book}agent.vcf`, {
      body: appleCard("agent", "Agent", "+1"),
      headers: { "content-type": "text/vcard" },
    });
    expect(put.status).toBe(201);
    expect(await statusOf(writer, "DELETE", `${book}agent.vcf`)).toBe(204);

    // Calendars' Permission, or organising mail, writes no card.
    const refusesWrites = async (allow: string[]) => {
      const other = await scoped(ada, {
        accountIds: null,
        allow,
        readOnly: false,
      });
      expect(await privilegesOf(other)).not.toContain("<D:write");
      const refused = await request(other, "PUT", `${book}agent.vcf`, {
        body: appleCard("agent", "Agent", "+1"),
        headers: { "content-type": "text/vcard" },
      });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("<D:need-privileges>");
      expect(await statusOf(other, "DELETE", `${book}me.vcf`)).toBe(403);
    };
    await refusesWrites(["calendars:write", "read"]);
    await refusesWrites(["mail:organise", "read"]);
    expect(await statusOf(ada, "GET", `${book}me.vcf`)).toBe(200);
  });

  test("a scope that leaves out the Personal Account is refused everything, OPTIONS included", async () => {
    const team = await inDirectory((store) => {
      const { id } = store.createSharedAccount({ name: "team" }).unwrap();
      store.recordPlacement(id, PLACED).unwrap();
      store.grant(ada.userId, id, "member").unwrap();
      return id;
    });
    const elsewhere = await scoped(ada, {
      accountIds: [team],
      readOnly: false,
    });
    for (const method of ["OPTIONS", "PROPFIND", "GET"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after another, as a client sends them
      expect(await statusOf(elsewhere, method, "/dav/"), method).toBe(403);
    }
  });
});
