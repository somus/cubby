import { openNodeDb } from "@cubby/sql/node";
import { describe, expect, test } from "vitest";

import {
  canonicalSecret,
  hashSecret,
  newAppPassword,
  newSessionToken,
  newWsTicket,
  sha256Hex,
} from "../src/crypto";
import { base32, base32Bytes, randomId } from "../src/ids";
import {
  LATEST_SCHEMA_VERSION,
  migrate,
  schemaVersion,
} from "../src/migrations";
import { normalizeAddress, normalizeDomain } from "../src/normalize";
import { ok, setup, tag } from "./helpers";

describe("migrations", () => {
  test("migrate is idempotent and records the version", () => {
    const db = openNodeDb();
    expect(schemaVersion(db)).toBe(0);
    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    const tables = () =>
      db.exec("SELECT name FROM sqlite_master ORDER BY name");
    const before = tables();
    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(tables()).toEqual(before);
  });

  test("v7 leaves an existing app password unrestricted", () => {
    const { db, dir, user } = setup();
    ok(dir.createAppPassword(user("alice").userId, "phone", "1".repeat(64)));
    db.run("ALTER TABLE app_passwords DROP COLUMN allowJson");
    db.run("UPDATE meta SET value = 6 WHERE key = 'schema_version'");
    expect(migrate(db)).toBe(7);
    expect(
      db.exec("SELECT readOnly, accountIdsJson, allowJson FROM app_passwords")
    ).toEqual([{ accountIdsJson: null, allowJson: null, readOnly: 0 }]);
  });

  test("v1 creates every Directory table", () => {
    const db = openNodeDb();
    migrate(db);
    const names = new Set(
      db
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'"
        )
        .map((r) => r.name)
    );
    for (const table of [
      "users",
      "accounts",
      "domains",
      "addresses",
      "grants",
      "app_passwords",
      "session_tokens",
      "ws_tickets",
      "share_tokens",
      "outbound",
      "send_counters",
      "audit",
      "idempotency_keys",
      "settings",
      "worker_versions",
    ]) {
      expect(names).toContain(table);
    }
  });

  test("foreign keys are enforced immediately", () => {
    const db = openNodeDb();
    migrate(db);
    expect(() =>
      db.transaction(() =>
        db.run(
          "INSERT INTO users (id, kind, externalIdentity, personalAccountId, primaryAddress, createdAt) VALUES ('u', 'human', 'u@x.y', 'nope', 'u@x.y', 0)"
        )
      )
    ).toThrow(/FOREIGN KEY/u);
    expect(db.exec("SELECT * FROM users")).toEqual([]);
  });
});

describe("normalization", () => {
  test("lowercases, strips +tag only when asked and converts IDN domains to punycode", () => {
    expect(tag(normalizeAddress("Foo.Bar+news@Example.COM"))).toBe(
      "invalidArguments"
    );
    expect(
      normalizeAddress("Foo.Bar+news@Example.COM", { stripTag: true }).unwrap()
    ).toEqual({
      address: "foo.bar@example.com",
      domain: "example.com",
      localPart: "foo.bar",
    });
    expect(normalizeAddress("a@Bücher.de").unwrap().domain).toBe(
      "xn--bcher-kva.de"
    );
    expect(normalizeDomain("mail.Example.com.").unwrap()).toBe(
      "mail.example.com"
    );
  });

  test("rejects IPv4 and IPv6 literals as Domains and in Addresses", () => {
    for (const literal of [
      "192.0.2.1",
      "0x7f.1",
      "10.1",
      "[::1]",
      "::1",
      "2001:db8::1",
      "[2001:db8::1]",
    ]) {
      expect(normalizeDomain(literal).isErr(), literal).toBe(true);
      expect(normalizeAddress(`a@${literal}`).isErr(), literal).toBe(true);
    }
    expect(normalizeDomain("1.example.com").unwrap()).toBe("1.example.com");
    expect(normalizeDomain("mx1.123abc").unwrap()).toBe("mx1.123abc");
  });

  test("rejects non-ASCII local parts and malformed input", () => {
    for (const bad of [
      "jürgen@example.com",
      "@example.com",
      "a@",
      "a b@example.com",
      "+tag@example.com",
      "a@localhost",
      "a@ex/ample.com",
      '"q"@example.com',
    ]) {
      expect(normalizeAddress(bad).isErr(), bad).toBe(true);
    }
  });
});

const enc = (text: string) => base32(new TextEncoder().encode(text));

describe("ids and crypto", () => {
  test("base32 matches RFC 4648 vectors in lowercase", () => {
    expect(enc("f")).toBe("my");
    expect(enc("foobar")).toBe("mzxw6ytboi");
  });

  test("base32Bytes reads back what base32 wrote", () => {
    expect(new TextDecoder().decode(base32Bytes("mzxw6ytboi"))).toBe("foobar");
    expect(base32Bytes("")).toEqual(new Uint8Array());
    for (const length of [1, 2, 3, 4, 5, 31, 32, 33]) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));
      expect(base32Bytes(base32(bytes))).toEqual(bytes);
    }
  });

  test("random ids are 128-bit lowercase base32", () => {
    const id = randomId();
    expect(id).toMatch(/^[a-z2-7]{26}$/u);
    expect(randomId()).not.toBe(id);
  });

  test("sha256Hex matches a known digest", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  test("an app password is four groups of eight and hashes the same however it is typed", async () => {
    const issued = await newAppPassword();
    expect(issued.secret).toMatch(/^[a-z2-7]{8}(?:-[a-z2-7]{8}){3}$/u);
    expect(await hashSecret(issued.secret)).toBe(issued.hash);
    expect(
      await hashSecret(issued.secret.toUpperCase().replaceAll("-", " "))
    ).toBe(issued.hash);
    expect(canonicalSecret("AB-cd ef")).toBe("abcdef");
  });

  test("session tokens carry 32 bytes and ws tickets 16", async () => {
    const token = await newSessionToken();
    expect(token.secret).toHaveLength(52);
    expect(await hashSecret(token.secret)).toBe(token.hash);
    expect(newWsTicket()).toHaveLength(26);
  });
});
