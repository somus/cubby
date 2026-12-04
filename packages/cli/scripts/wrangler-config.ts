#!/usr/bin/env bun
// Renders the deployable Wrangler configs (src/wrangler-config.ts). With no arguments, the
// repository root's wrangler.jsonc, which the Deploy to Cloudflare button deploys and which is
// committed; with `--env <name>`, an Operator's environment from
// packages/worker/environments/<name>.jsonc, for `wrangler -c`.
import path from "node:path";
import { parseArgs } from "node:util";

import { $ } from "bun";

import { environmentName } from "../src/schemas";
import {
  writeButtonConfig,
  writeEnvironmentConfigs,
} from "../src/wrangler-config";

const root = path.resolve(import.meta.dir, "../../..");
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { env: { type: "string" } },
  strict: true,
});

if (values.env === undefined) {
  const file = await writeButtonConfig(root);
  // Committed, so it takes the repository's formatting.
  await $`bun x oxfmt ${file}`.cwd(root).quiet();
  console.log(file);
} else {
  const env = environmentName.safeParse(values.env);
  if (!env.success) {
    console.error(env.error.issues[0]?.message);
    process.exit(2);
  }
  const files = await writeEnvironmentConfigs(root, env.data);
  console.log(`${files.worker}\n${files.bridge}`);
}
