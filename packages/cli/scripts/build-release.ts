// Builds the release artifacts into dist/release/: a `cubby` binary per platform with the relay
// embedded for `relay deploy`, the relay's own tarball, and SHA256SUMS over all of them.
// `--tag vX.Y.Z` refuses a tag that is not the root package.json's version.
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { $ } from "bun";

import rootPackage from "../../../package.json" with { type: "json" };

const TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
] as const;

const root = path.resolve(import.meta.dirname, "../../..");
const { version } = rootPackage;
const { values } = parseArgs({ options: { tag: { type: "string" } } });
if (values.tag !== undefined && values.tag !== `v${version}`) {
  console.error(
    `tag ${values.tag} is not v${version}, the version in package.json`
  );
  process.exit(2);
}

const out = path.join(root, "dist/release");
const stage = path.join(root, "dist/stage");
await rm(out, { force: true, recursive: true });
await rm(stage, { force: true, recursive: true });
await mkdir(out, { recursive: true });

const built = async (config: Bun.BuildConfig) => {
  const result = await Bun.build(config);
  if (!result.success) {
    throw new AggregateError(result.logs, "bun build failed");
  }
  return result;
};

/** Packs `dir` into `<out>/<name>.tar.gz` under a top-level directory `name`. */
const pack = async (dir: string, name: string) => {
  await $`tar -czf ${path.join(out, `${name}.tar.gz`)} -C ${path.dirname(dir)} ${path.basename(dir)}`;
};

const relaySource = path.join(root, "packages/relay");
const relayBuild = await built({
  entrypoints: [path.join(relaySource, "src/main.ts")],
  target: "bun",
});
const [relayBundle] = relayBuild.outputs;
if (!relayBundle) {
  throw new Error("bun build wrote no relay.js");
}
const relay = {
  composeYaml: await readFile(path.join(relaySource, "compose.yaml"), "utf-8"),
  relayJs: await relayBundle.text(),
};

const relayName = `cubby-relay-v${version}`;
const relayDir = path.join(stage, relayName);
await mkdir(relayDir, { recursive: true });
await writeFile(path.join(relayDir, "relay.js"), relay.relayJs);
await writeFile(path.join(relayDir, "compose.yaml"), relay.composeYaml);
await copyFile(
  path.join(relaySource, "README.md"),
  path.join(relayDir, "README.md")
);
await pack(relayDir, relayName);

// One target at a time: each compile holds a whole runtime and binary in memory.
for (const target of TARGETS) {
  // oxlint-disable no-await-in-loop
  const name = `cubby-v${version}-${target}`;
  const dir = path.join(stage, name);
  await built({
    compile: { outfile: path.join(dir, "cubby"), target: `bun-${target}` },
    define: { CUBBY_RELAY: JSON.stringify(relay) },
    entrypoints: [path.join(root, "packages/cli/src/index.ts")],
    minify: true,
  });
  await copyFile(path.join(root, "LICENSE"), path.join(dir, "LICENSE"));
  await pack(dir, name);
  // oxlint-enable no-await-in-loop
}
await rm(stage, { force: true, recursive: true });

const artifacts = await readdir(out);
const sums = await Promise.all(
  artifacts.toSorted().map(async (file) => {
    const digest = createHash("sha256")
      .update(await readFile(path.join(out, file)))
      .digest("hex");
    return `${digest}  ${file}\n`;
  })
);
await writeFile(path.join(out, "SHA256SUMS"), sums.join(""));
console.log(sums.join("").trim());
