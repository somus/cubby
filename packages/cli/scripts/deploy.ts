#!/usr/bin/env bun
import path from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import { createClient, resolveProfile } from "../src/client";
import {
  DEPLOY_EXIT,
  deploy,
  deployExitCode,
  rollback,
} from "../src/deployment";
import type { CommandRunner, DeployOutcome } from "../src/deployment";
import { environmentName } from "../src/schemas";
import { writeEnvironmentConfigs } from "../src/wrangler-config";

const usage = "Usage: deploy.ts --env <name> [--rollback <version>]";

const optionsSchema = z.strictObject({
  env: environmentName,
  rollback: z.string().trim().min(1).optional(),
});

const parseOptions = () => {
  const { values } = parseArgs({
    allowPositionals: false,
    args: Bun.argv.slice(2),
    options: {
      env: { type: "string" },
      rollback: { type: "string" },
    },
    strict: true,
  });
  return optionsSchema.safeParse(values);
};

/** Copies a child stream to the terminal while keeping a copy for parsing and error reports. */
const tee = async (
  stream: ReadableStream<Uint8Array>,
  sink: NodeJS.WriteStream
): Promise<string> => {
  const decoder = new TextDecoder();
  let captured = "";
  for await (const chunk of stream) {
    sink.write(chunk);
    captured += decoder.decode(chunk, { stream: true });
  }
  return captured + decoder.decode();
};

const runner: CommandRunner = {
  run: async (command, { cwd, env }) => {
    process.stderr.write(`\n$ ${command.join(" ")}\n`);
    const child = Bun.spawn([...command], {
      cwd,
      env: env ?? process.env,
      stderr: "pipe",
      stdin: "inherit",
      stdout: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      tee(child.stdout, process.stdout),
      tee(child.stderr, process.stderr),
      child.exited,
    ]);
    return { exitCode, stderr, stdout };
  },
};

const describe = (outcome: DeployOutcome, env: string, rolling: boolean) => {
  if (outcome.status === "deployed") {
    const action = rolling ? "Rolled back" : "Deployed";
    return outcome.doctor === "healthy"
      ? `${action} ${env} Worker version ${outcome.version}; doctor is healthy.`
      : `${action} ${env} Worker version ${outcome.version}, but doctor is unhealthy (see its report above).`;
  }
  const state = outcome.live
    ? `The release is live${outcome.version ? ` as ${outcome.version}` : ""}, but the "${outcome.step}" step failed`
    : `Step "${outcome.step}" failed; nothing was released`;
  return `${state}: ${outcome.message}${outcome.stderr ? `\n--- ${outcome.step} stderr (tail) ---\n${outcome.stderr}` : ""}`;
};

const root = path.resolve(import.meta.dir, "../../..");

/**
 * Workers Builds, which the Deploy to Cloudflare button sets up, runs the root `deploy` script with
 * no arguments: deploy the root's committed wrangler.jsonc with the workspace's Wrangler, and
 * nothing else (no profile, no tests, no recording). Wrangler writes straight to the build's own
 * streams and reads no input: nothing here parses its output, and the build log is the only place
 * an Operator sees it.
 */
const deployButtonBuild = async (): Promise<number> => {
  const command = [
    "bun",
    "x",
    "wrangler",
    "deploy",
    "--config",
    path.join(root, "wrangler.jsonc"),
  ];
  console.log(`$ ${command.join(" ")}`);
  const child = Bun.spawn(command, {
    cwd: path.join(root, "packages/worker"),
    stderr: "inherit",
    stdin: "ignore",
    stdout: "inherit",
  });
  return await child.exited;
};

const main = async (): Promise<number> => {
  if (process.env.WORKERS_CI === "1" && Bun.argv.length === 2) {
    return await deployButtonBuild();
  }
  let options: ReturnType<typeof parseOptions>;
  try {
    options = parseOptions();
  } catch {
    console.error(usage);
    return DEPLOY_EXIT.usage;
  }
  if (!options.success) {
    console.error(usage);
    return DEPLOY_EXIT.usage;
  }

  // Deploy always uses the profile named after --env; CUBBY_URL/CUBBY_TOKEN are ignored.
  const profile = await resolveProfile({
    ignoreEnvironment: true,
    profile: options.data.env,
    warn: (message) => console.error(message),
  });
  if (profile.isErr()) {
    console.error(
      `${profile.error.message}. Deploy records the release through the '${options.data.env}' profile.`
    );
    return DEPLOY_EXIT.failed;
  }

  let config: string;
  try {
    ({ worker: config } = await writeEnvironmentConfigs(
      root,
      options.data.env
    ));
  } catch (error) {
    console.error(
      `Cannot render the '${options.data.env}' Wrangler config from packages/worker/environments/${options.data.env}.jsonc: ${error instanceof Error ? error.message : "unknown error"}`
    );
    return DEPLOY_EXIT.failed;
  }
  const common = {
    client: createClient(profile.value),
    environment: options.data.env,
    paths: {
      cli: path.resolve(root, "packages/cli"),
      config,
      root,
      worker: path.resolve(root, "packages/worker"),
    },
    runner,
  };
  const rolling = options.data.rollback !== undefined;
  const outcome =
    options.data.rollback === undefined
      ? await deploy(common)
      : await rollback({ ...common, targetVersion: options.data.rollback });
  const message = describe(outcome, options.data.env, rolling);
  if (outcome.status === "deployed" && outcome.doctor === "healthy") {
    console.log(message);
  } else {
    console.error(message);
  }
  return deployExitCode(outcome);
};

try {
  process.exitCode = await main();
} catch (error) {
  console.error(
    `Deployment command failed: ${error instanceof Error ? error.message : "unknown error"}`
  );
  process.exitCode = DEPLOY_EXIT.failed;
}
