import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeAll, describe, expect, test } from "vitest";

import { resolveStatic } from "../../src/bulwark/static";

let root = "";

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "bulwark-static-"));
  const files = [
    "index.html",
    "404.html",
    "config.json",
    "en/index.html",
    "en/mail/index.html",
    "_next/static/app.js",
  ];
  await Promise.all(
    files.map(async (file) => {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), file);
    })
  );
});

const resolved = (pathname: string) => {
  const { file, status } = resolveStatic(root, pathname);
  return [path.relative(root, file), status];
};

describe("Bulwark Lite static site", () => {
  test("serve files, and a directory's index.html", () => {
    expect(resolved("/_next/static/app.js")).toEqual([
      "_next/static/app.js",
      200,
    ]);
    expect(resolved("/")).toEqual(["index.html", 200]);
    expect(resolved("/en/")).toEqual(["en/index.html", 200]);
  });

  test("answer a deep link below a surface with that surface's shell", () => {
    expect(resolved("/en/mail/folder/inbox")).toEqual([
      "en/mail/index.html",
      200,
    ]);
    expect(resolved("/en/calendar/week")).toEqual(["404.html", 404]);
  });

  test("answer anything else, and any path outside the root, with 404.html", () => {
    expect(resolved("/missing.js")).toEqual(["404.html", 404]);
    expect(resolved("/../secret")).toEqual(["404.html", 404]);
    expect(resolved("/%2e%2e/secret")).toEqual(["404.html", 404]);
    expect(resolved("/%E0%A4%A")).toEqual(["404.html", 404]);
  });
});
