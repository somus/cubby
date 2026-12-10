/* oxlint-disable no-await-in-loop, no-use-before-define -- ordered HTTP workflows are declared after the command catalog */
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Role } from "@cubby/model";
import { Result } from "@cubby/result";
import { defineCommand, renderUsage, runCommand } from "citty";
import type { ArgsDef, CommandDef } from "citty";
import { z } from "zod";

import rootPackage from "../../../package.json" with { type: "json" };
import { headerCanary } from "./canary";
import {
  createClient,
  DEFAULT_TIMEOUT_MS,
  exitCode,
  invalid,
  isLoopback,
  resolveProfile,
  runTokenCommand,
  saveProfile,
} from "./client";
import type {
  AdminClient,
  ApiRequest,
  CliProblem,
  ResolvedProfile,
} from "./client";
import { exportContacts, importContacts } from "./contacts";
import { doctor } from "./doctor";
import { exportAccount } from "./export";
import type { ExportFormat } from "./export";
import { createIdentity, listIdentities } from "./identity";
import {
  HEALTHY_INFRA_STATUSES,
  R2_LOCATIONS,
  runInfrastructure,
} from "./infra";
import type { InfrastructureReport } from "./infra";
import { readMaildir, readMbox } from "./mail-source";
import { mcpServer, serveStdio } from "./mcp";
import { mobileconfig, profileHosts } from "./mobileconfig";
import { moveOutcome, moveStateOf, restoreStateOf } from "./move-status";
import type { MoveLine } from "./move-status";
import { formatOutput } from "./output";
import { pushMessages } from "./push";
import {
  deployRelay,
  relayHints,
  relaySources,
  sshHost,
  tlsProbe,
} from "./relay-deploy";
import type { Probe, RemoteHost } from "./relay-deploy";
import { ENVIRONMENTS, environmentName, location, text } from "./schemas";
import type { Environment } from "./schemas";
import { promptSecret, readStdin } from "./secret";

const date = z.iso.date();
/** How often a step command asks again for a step another client is running, a second apart. */
const STEP_RUNNING_RETRIES = 60;
const RUNNING_WAIT_MS = 1000;
/** How often a step command retries a transient failure in a row: 2, 4, 8, 16 and 32 s later. */
const STEP_FAILURE_RETRIES = 5;
/** Pending answers with the same progress in a row that end a step command: it is not advancing. */
const STEP_REPEATS = 5;
const instant = z.iso.datetime({ offset: true });
const jsonObject = z.string().transform((value, ctx) => {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* Validation below intentionally does not echo a potentially secret value. */
  }
  ctx.addIssue({ code: "custom", message: "Expected a JSON object" });
  return z.NEVER;
});
interface Field {
  schema: z.ZodType;
  positional?: boolean;
  boolean?: boolean;
  target?: string;
}
const argumentType = (value: Field): "positional" | "boolean" | "string" => {
  if (value.positional) {
    return "positional";
  }
  return value.boolean ? "boolean" : "string";
};
type Fields = Record<string, Field>;
type Values = Record<string, unknown>;
const field = (schema: z.ZodType = text, positional = false): Field => ({
  positional,
  schema,
});
const optional = (schema: z.ZodType = text): Field => field(schema.optional());
const flag = (): Field => ({ boolean: true, schema: z.boolean().optional() });
const id = { id: field(text, true) };
const account = { "account-id": { ...field(), target: "accountId" } };
const user = { "user-id": { ...field(), target: "userId" } };
const optionalUser = { "user-id": { ...optional(), target: "userId" } };
const role = {
  role: field(z.enum(["reader", "member", "admin"] satisfies Role[])),
};
const displayName = {
  "display-name": { ...optional(), target: "displayName" },
};
const placement = {
  location: { ...optional(location), target: "locationHint" },
};
const save = { "save-profile": optional() };
/** `account import start`'s fields that go into the body as they are; the password is not one. */
const importStart = {
  "folder-map": { ...optional(jsonObject), target: "folderMap" },
  host: field(),
  port: field(z.coerce.number().pipe(z.literal(993)).default(993)),
  username: field(),
};
const patch = { data: field(jsonObject) };
const s = (values: Values, key: string): string => values[key] as string;
const encoded = (values: Values, key = "id") =>
  encodeURIComponent(s(values, key));
const bodyFields = (values: Values, fields: Fields): Values =>
  Object.fromEntries(
    Object.entries(fields)
      .filter(([key]) => values[key] !== undefined)
      .map(([key, value]) => [value.target ?? key, values[key]])
  );
const queryFields = (values: Values, fields: Fields): Record<string, string> =>
  Object.fromEntries(
    Object.entries(bodyFields(values, fields)).map(([key, value]) => [
      key,
      String(value),
    ])
  );

const requireUser = (values: Values): Result<string, CliProblem> =>
  values["user-id"] === undefined
    ? Result.err(
        invalid(
          "--user-id is required: Operator app-password routes act on an explicit User (find it with `cubby user list`)"
        )
      )
    : Result.ok(s(values, "user-id"));

interface Runtime {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  profilesPath?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Standard input, read whole (`--password-stdin`). */
  readStdin?: () => Promise<string>;
  /** A secret typed at the terminal with echo off; null when there is no terminal. */
  promptSecret?: (prompt: string) => Promise<string | null>;
  /** `relay deploy`'s host, probe and built sources; ssh, TLS and the checkout by default. */
  relay?: {
    remote: (target: string) => RemoteHost;
    probe: Probe;
    sources: typeof relaySources;
  };
}
interface Session {
  client: AdminClient;
  profile: ResolvedProfile;
}
type Operation = (values: Values) => Promise<Result<unknown, CliProblem>>;
/** What a command answers when it wrote its own output to stdout, which `report` then leaves alone. */
const PRINTED = Symbol("printed");
/** A line for stderr after a command succeeded, or null for none. */
type Notice = (values: Values, value: unknown) => string | null;

const globals: ArgsDef = {
  "idempotency-key": {
    description: "Idempotency-Key for the command's write (default: random)",
    type: "string",
  },
  json: { type: "boolean" },
  profile: { type: "string" },
  timeout: {
    description: "Seconds to wait for each response (default 30)",
    type: "string",
  },
};
const isEnvironment = (value: unknown): value is Environment =>
  ENVIRONMENTS.includes(value as (typeof ENVIRONMENTS)[number]);

const group = (subCommands: Record<string, CommandDef>): CommandDef =>
  defineCommand({ subCommands });

const commandHelp = async (
  root: CommandDef,
  args: string[]
): Promise<string> => {
  let selected = root;
  const names = ["cubby"];
  for (const name of args) {
    if (name.startsWith("-")) {
      break;
    }
    const children =
      typeof selected.subCommands === "function"
        ? await selected.subCommands()
        : await selected.subCommands;
    const child = children?.[name];
    if (!child) {
      break;
    }
    selected = typeof child === "function" ? await child() : await child;
    names.push(name);
  }
  const meta =
    typeof selected.meta === "function"
      ? await selected.meta()
      : await selected.meta;
  return renderUsage({
    ...selected,
    meta: {
      ...meta,
      description: meta?.description ?? `${names.at(-1)} commands`,
      name: names.join(" "),
    },
  });
};

/**
 * Where `account import start` reads the old provider's password from, besides standard input and a
 * prompt. Typed before the command it lands in the shell history, so the prompt or
 * `--password-stdin` is the better source; there is no password flag for the same reason.
 */
const IMPORT_PASSWORD_ENV = "CUBBY_IMPORT_PASSWORD";

// oxlint-disable-next-line complexity -- argument dispatch and command registration share one invocation scope
export const runCli = async (
  rawArgs: string[],
  runtime: Runtime = {}
): Promise<number> => {
  const env = runtime.env ?? process.env;
  const stdout =
    runtime.stdout ?? ((value) => process.stdout.write(`${value}\n`));
  const stderr =
    runtime.stderr ?? ((value) => process.stderr.write(`${value}\n`));
  let code = 0;
  let json = false;
  const options: Record<string, string | undefined> = {};
  const args: string[] = [];
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index] as string;
    if (arg === "--") {
      args.push(...rawArgs.slice(index));
      break;
    }
    const global =
      /^--(?<name>profile|timeout|idempotency-key)(?:=(?<value>.*))?$/u.exec(
        arg
      )?.groups;
    if (arg === "--json") {
      json = true;
    } else if (global?.name) {
      let { value } = global;
      if (value === undefined) {
        index += 1;
        value = rawArgs[index];
      }
      if (!value || value.startsWith("-")) {
        stderr(`--${global.name} requires a value`);
        return 2;
      }
      options[global.name] = value;
    } else {
      args.push(arg);
    }
  }
  const profileName = options.profile;
  const timeoutSeconds =
    options.timeout === undefined ? undefined : Number(options.timeout);
  if (
    timeoutSeconds !== undefined &&
    !(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0)
  ) {
    stderr("--timeout requires a positive number of seconds");
    return 2;
  }
  const timeoutMs =
    timeoutSeconds === undefined ? DEFAULT_TIMEOUT_MS : timeoutSeconds * 1000;
  const idempotencyKey = options["idempotency-key"];
  if (
    idempotencyKey !== undefined &&
    !/^[\u0021-\u007E]{1,255}$/u.test(idempotencyKey)
  ) {
    stderr("--idempotency-key must be 1 to 255 visible ASCII characters");
    return 2;
  }
  /** Commands that issue several writes refuse a fixed key, which would replay one response for all. */
  const singleWriteOnly = (): Result<void, CliProblem> =>
    idempotencyKey === undefined
      ? Result.ok()
      : Result.err(
          invalid("--idempotency-key applies to single-write commands only")
        );
  /** Every value of a repeatable flag; the argument parser keeps only the last. */
  const repeated = (name: string): string[] =>
    args.flatMap((arg, index) => {
      if (arg === `--${name}`) {
        return args[index + 1] ?? [];
      }
      return arg.startsWith(`--${name}=`) ? arg.slice(name.length + 3) : [];
    });
  const clientOptions = {
    timeoutMs,
    ...(runtime.fetch === undefined ? {} : { fetch: runtime.fetch }),
  };
  const report = (result: Result<unknown, CliProblem>) => {
    if (result.isErr()) {
      code = exitCode(result.error.status);
      stderr(
        json
          ? JSON.stringify(result.error)
          : `${result.error.code}: ${result.error.message}${result.error.details === undefined ? "" : `\n${formatOutput(result.error.details)}`}`
      );
    } else if (result.value !== PRINTED) {
      stdout(formatOutput(result.value, json));
    }
  };
  /** An import's report is printed whole, and one that lists failed items exits 1, as a server failure. */
  const failing = <T extends { failed: readonly unknown[] }>(
    result: Result<T, CliProblem>
  ): Result<T, CliProblem> => {
    if (result.isOk() && result.value.failed.length > 0) {
      code = 1;
    }
    return result;
  };
  const connect = async (
    write: "single" | "many" = "single",
    waitMs = timeoutMs
  ): Promise<Result<Session, CliProblem>> => {
    const resolved = await resolveProfile({
      env,
      warn: stderr,
      ...(profileName === undefined ? {} : { profile: profileName }),
      ...(runtime.profilesPath === undefined
        ? {}
        : { path: runtime.profilesPath }),
    });
    return resolved.map((profile) => ({
      client: createClient(profile, {
        ...clientOptions,
        timeoutMs: waitMs,
        ...(write === "single" && idempotencyKey !== undefined
          ? { idempotencyKey }
          : {}),
      }),
      profile,
    }));
  };
  const request = async (input: ApiRequest, waitMs = timeoutMs) => {
    const session = await connect("single", waitMs);
    return session.isErr() ? session : session.value.client.request(input);
  };
  /** The session of a command that issues several writes; it refuses a fixed idempotency key. */
  const connectForWrites = (): Promise<Result<Session, CliProblem>> => {
    const single = singleWriteOnly();
    return single.isErr()
      ? Promise.resolve(Result.err(single.error))
      : connect("many");
  };
  /** The IMAP password: the environment, standard input with --password-stdin, else a prompt. */
  const importPassword = async (
    values: Values
  ): Promise<Result<string, CliProblem>> => {
    const fromEnv = env[IMPORT_PASSWORD_ENV];
    let password: string | null;
    if (values["password-stdin"] === true) {
      password = await (runtime.readStdin ?? readStdin)();
    } else if (fromEnv) {
      password = fromEnv;
    } else {
      password = await (runtime.promptSecret ?? promptSecret)(
        `IMAP password for ${s(values, "username")} at ${s(values, "host")}: `
      );
    }
    return password
      ? Result.ok(password)
      : Result.err(
          invalid(
            `No IMAP password: set ${IMPORT_PASSWORD_ENV}, pipe it with --password-stdin, or run in a terminal to be asked`
          )
        );
  };
  const command = (
    description: string,
    fields: Fields,
    operation: Operation,
    notice?: Notice
  ): CommandDef =>
    defineCommand({
      args: {
        ...globals,
        ...Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [
            key,
            {
              required: !value.schema.isOptional(),
              type: argumentType(value),
            },
          ])
        ),
      } as ArgsDef,
      meta: { description },
      run: async (context) => {
        const aliases = new Set(
          [...Object.keys(fields), ...Object.keys(globals), "_"].map((key) =>
            key.replaceAll("-", "").toLowerCase()
          )
        );
        if (
          Object.keys(context.args).some(
            (key) => !aliases.has(key.replaceAll("-", "").toLowerCase())
          ) ||
          context.args._.length >
            Object.values(fields).filter((value) => value.positional).length
        ) {
          report(
            Result.err(invalid("Unknown option or excess positional argument"))
          );
          return;
        }
        const parsed = z
          .object(
            Object.fromEntries(
              Object.entries(fields).map(([key, value]) => [key, value.schema])
            )
          )
          .safeParse(
            Object.fromEntries(
              Object.keys(fields).map((key) => [key, context.args[key]])
            )
          );
        if (!parsed.success) {
          report(
            Result.err(
              invalid(
                parsed.error.issues
                  .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
                  .join("; ")
              )
            )
          );
          return;
        }
        const result = await operation(parsed.data);
        report(result);
        const line = result.isOk() ? notice?.(parsed.data, result.value) : null;
        if (line) {
          stderr(line);
        }
      },
    });
  const http = (
    description: string,
    fields: Fields,
    build: (values: Values) => ApiRequest,
    notice?: Notice
  ) => command(description, fields, (values) => request(build(values)), notice);
  const crud = (resource: string, create: Fields, notice?: Notice) => ({
    create: http(
      `Create ${resource}`,
      create,
      (values) => ({
        body: bodyFields(values, create),
        method: "POST",
        path: `/admin/${resource}`,
      }),
      notice
    ),
    delete: http(`Delete ${resource}`, id, (values) => ({
      method: "DELETE",
      path: `/admin/${resource}/${encoded(values)}`,
    })),
    get: http(`Read ${resource}`, id, (values) => ({
      method: "GET",
      path: `/admin/${resource}/${encoded(values)}`,
    })),
    list: http(`List ${resource}`, {}, () => ({
      method: "GET",
      path: `/admin/${resource}`,
    })),
    patch: http(
      `Patch ${resource} with --data JSON`,
      { ...id, ...patch },
      (values) => ({
        body: values.data,
        method: "PATCH",
        path: `/admin/${resource}/${encoded(values)}`,
      })
    ),
  });
  const accountAction = (
    action: string,
    fields: Fields = {},
    body: (values: Values) => unknown = () => ({})
  ) =>
    http(action, { ...id, ...fields }, (values) => ({
      body: body(values),
      method: "POST",
      path: `/admin/accounts/${encoded(values)}/${action}`,
    }));
  const domainAction = (
    action: string,
    fields: Fields = {},
    body: (values: Values) => unknown = () => ({})
  ) =>
    command(action, { name: field(text, true), ...fields }, async (values) => {
      const domains = await request({ method: "GET", path: "/admin/domains" });
      if (domains.isErr()) {
        return domains;
      }
      const parsed = z
        .array(z.object({ id: text, name: text }))
        .safeParse(domains.value);
      if (!parsed.success) {
        return Result.err({
          code: "invalidResponse",
          message: "Invalid Domain list",
          status: 502,
        });
      }
      const wanted = s(values, "name").toLowerCase().replace(/\.$/u, "");
      const domain =
        parsed.data.find((item) => item.id === values.name) ??
        parsed.data.find(
          (item) => item.name.toLowerCase().replace(/\.$/u, "") === wanted
        );
      return domain
        ? request({
            body: body(values),
            method: "POST",
            path: `/admin/domains/${encodeURIComponent(domain.id)}/${action}`,
          })
        : Result.err({
            code: "notFound",
            message: "Domain not found",
            status: 404,
          });
    });
  const filters: Fields = {
    "account-id": { ...optional(), target: "accountId" },
    "user-id": { ...optional(), target: "userId" },
  };
  const addressFilters: Fields = {
    "account-id": filters["account-id"] as Field,
    "domain-id": { ...optional(), target: "domainId" },
  };
  const grantFields = { ...user, ...account, ...role };
  const grantIdentity = { ...user, ...account };
  const identityCreate: Fields = {
    "account-id": filters["account-id"] as Field,
    email: optional(z.email()),
    name: optional(),
  };
  const auditFields: Fields = {
    action: optional(),
    actor: optional(),
    "resource-type": { ...optional(), target: "resourceType" },
    since: optional(z.coerce.number().int().nonnegative()),
    until: optional(z.coerce.number().int().nonnegative()),
  };
  const infraFields: Fields = {
    "access-application-id": optional(),
    "access-audience": optional(),
    "account-id": optional(),
    env: field(environmentName),
    "replica-bucket": optional(),
  };
  const infra = async (
    values: Values,
    apply: boolean,
    environment: Environment
  ): Promise<Result<InfrastructureReport, CliProblem>> => {
    const config = z
      .object({ accessApplicationId: text, accountId: text, token: text })
      .safeParse({
        accessApplicationId:
          values["access-application-id"] ?? env.CUBBY_ACCESS_APPLICATION_ID,
        accountId: values["account-id"] ?? env.CLOUDFLARE_ACCOUNT_ID,
        token: env.CLOUDFLARE_API_TOKEN,
      });
    if (!config.success) {
      return Result.err(
        invalid(
          "Infrastructure checks require CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, and CUBBY_ACCESS_APPLICATION_ID (or corresponding flags)"
        )
      );
    }
    const bucketLocation = bucketLocationHint(
      values.location as string | undefined,
      apply && environment === "production"
    );
    if (bucketLocation.isErr()) {
      return bucketLocation;
    }
    const infrastructureReport = await runInfrastructure({
      ...config.data,
      ...bucketLocation.value,
      apply,
      env: environment,
      timeoutMs,
      ...(runtime.fetch === undefined ? {} : { fetch: runtime.fetch }),
      ...(values["access-audience"] === undefined
        ? {}
        : { accessAudience: s(values, "access-audience") }),
      ...(values["replica-bucket"] === undefined
        ? {}
        : { replicaBucket: s(values, "replica-bucket") }),
    });
    return Result.ok(infrastructureReport);
  };
  /**
   * A secret `relay deploy` sends: the trimmed stdout of `--<name>-command` (run as a profile's
   * tokenCommand) or the value of the variable `--<name>-env` names; never shown.
   */
  const relaySecret = async (
    values: Values,
    name: string
  ): Promise<Result<string | null, CliProblem>> => {
    const secretCommand = values[`${name}-command`] as string | undefined;
    const variable = values[`${name}-env`] as string | undefined;
    if (secretCommand !== undefined && variable !== undefined) {
      return Result.err(
        invalid(`Give --${name}-command or --${name}-env, not both`)
      );
    }
    if (variable !== undefined) {
      const value = env[variable]?.trim();
      return value
        ? Result.ok(value)
        : Result.err(
            invalid(`--${name}-env names ${variable}, which is unset or empty`)
          );
    }
    if (secretCommand === undefined) {
      return Result.ok(null);
    }
    const output = await runTokenCommand(secretCommand);
    if ("failure" in output) {
      return Result.err(
        invalid(
          `--${name}-command ${output.failure}; it runs with no input, so a command that prompts fails`
        )
      );
    }
    const value = output.stdout.trim();
    return value
      ? Result.ok(value)
      : Result.err(invalid(`--${name}-command printed nothing`));
  };
  const relayFields: Fields = {
    "bridge-secret-command": optional(),
    "bridge-secret-env": optional(),
    "bridge-url": optional(z.url({ protocol: /^https$/u })),
    dir: { schema: text.default("cubby-relay") },
    "dns-token-command": optional(),
    "dns-token-env": optional(),
    "mail-host": optional(z.hostname()),
    ssh: field(
      z.string().regex(/^[^-\s][^\s]*$/u, "user@host or an ssh alias")
    ),
  };
  /** The route `relay deploy` adds, or null for none; its parts come all together or not at all. */
  const relayRoute = async (
    values: Values
  ): Promise<
    Result<
      { bridgeSecret: string; bridgeUrl: string; mailHost: string } | null,
      CliProblem
    >
  > => {
    const mailHost = values["mail-host"] as string | undefined;
    const bridgeUrl = values["bridge-url"] as string | undefined;
    const bridgeSecret = await relaySecret(values, "bridge-secret");
    if (bridgeSecret.isErr()) {
      return bridgeSecret;
    }
    if (
      mailHost !== undefined &&
      bridgeUrl !== undefined &&
      bridgeSecret.value !== null
    ) {
      return Result.ok({
        bridgeSecret: bridgeSecret.value,
        bridgeUrl: new URL(bridgeUrl).origin,
        mailHost,
      });
    }
    return mailHost === undefined &&
      bridgeUrl === undefined &&
      bridgeSecret.value === null
      ? Result.ok(null)
      : Result.err(
          invalid(
            "A route needs --mail-host, --bridge-url and one of --bridge-secret-command and --bridge-secret-env"
          )
        );
  };
  const relayDeploy = async (
    values: Values
  ): Promise<Result<unknown, CliProblem>> => {
    const route = await relayRoute(values);
    if (route.isErr()) {
      return route;
    }
    const dnsToken = await relaySecret(values, "dns-token");
    if (dnsToken.isErr()) {
      return dnsToken;
    }
    const relay = runtime.relay ?? {
      probe: tlsProbe,
      remote: sshHost,
      sources: relaySources,
    };
    const sources = await relay.sources();
    if (sources.isErr()) {
      return sources;
    }
    const reports = await deployRelay({
      ...sources.value,
      dir: s(values, "dir"),
      dnsToken: dnsToken.value,
      probe: relay.probe,
      progress: stderr,
      remote: relay.remote(s(values, "ssh")),
      route: route.value,
      sleep: runtime.sleep ?? delay,
    });
    const hints = reports.isOk() ? relayHints(reports.value) : [];
    if (hints.length > 0) {
      code = 1;
    }
    for (const hint of hints) {
      stderr(hint);
    }
    return reports;
  };
  const reveal = async (
    response: Result<unknown, CliProblem>,
    values: Values,
    url: string
  ) => {
    if (response.isErr() || values["save-profile"] === undefined) {
      return response;
    }
    const payload = z
      .object({ appPassword: text.optional(), secret: text.optional() })
      .safeParse(response.value);
    const secret = payload.success
      ? (payload.data.secret ?? payload.data.appPassword)
      : undefined;
    if (!secret) {
      return Result.err({
        code: "invalidResponse",
        message: "Response has no app password",
        status: 502,
      });
    }
    try {
      const saved = await saveProfile(
        s(values, "save-profile"),
        { token: secret, url },
        runtime.profilesPath
      );
      if (saved.isErr()) {
        stdout(formatOutput(response.value, json));
        return saved;
      }
    } catch (error) {
      stdout(formatOutput(response.value, json));
      throw error;
    }
    return response;
  };
  const bootstrapFields: Fields = {
    "access-audience": { ...field(), target: "accessAudience" },
    "access-certs-url": { ...field(z.url()), target: "accessCertsUrl" },
    address: field(z.email()),
    "canonical-host": { ...field(), target: "canonicalHost" },
    domain: field(),
    "external-identity": { ...optional(z.email()), target: "externalIdentity" },
    ...displayName,
    "cloudflare-account-id": {
      ...optional(),
      target: "cloudflareAccountId",
    },
    "send-events-queue-id": { ...optional(), target: "sendEventsQueueId" },
    "worker-name": { ...optional(), target: "workerName" },
  };
  const bootstrap = command(
    "Bootstrap with flags; BOOTSTRAP_TOKEN and CUBBY_URL supply credentials",
    { ...bootstrapFields, ...save },
    async (values) => {
      const url = env.CUBBY_URL;
      const token = env.BOOTSTRAP_TOKEN;
      if (!url || !token) {
        return Result.err(invalid("Set CUBBY_URL and BOOTSTRAP_TOKEN"));
      }
      const profile = await resolveProfile({
        env: { CUBBY_TOKEN: token, CUBBY_URL: url },
      });
      if (profile.isErr()) {
        return profile;
      }
      const response = await createClient(profile.value, {
        ...clientOptions,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }).request({
        body: bodyFields(values, bootstrapFields),
        method: "POST",
        path: "/admin/setup",
      });
      return reveal(response, values, url);
    }
  );
  const push = (format: "mbox" | "maildir") =>
    command(
      format === "mbox"
        ? "Import an mbox file through JMAP upload and Email/import"
        : "Import a Maildir (cur/, new/ and Maildir++ .Folder/ subfolders) through JMAP",
      {
        ...id,
        path: field(text, true),
        ...(format === "mbox" ? { mailbox: optional() } : {}),
      },
      async (values) => {
        const single = singleWriteOnly();
        if (single.isErr()) {
          return single;
        }
        const source = s(values, "path");
        let info;
        try {
          info = await stat(source);
        } catch {
          return Result.err(invalid(`Cannot read ${source}`));
        }
        if (format === "mbox" ? !info.isFile() : !info.isDirectory()) {
          return Result.err(
            invalid(
              format === "mbox"
                ? "push-mbox expects an mbox file"
                : "push-maildir expects a Maildir directory"
            )
          );
        }
        const session = await connect("many");
        if (session.isErr()) {
          return session;
        }
        const mailbox =
          (values.mailbox as string | undefined) ??
          path.basename(source).replace(/\.mbox$/iu, "");
        return failing(
          await pushMessages(
            session.value.profile,
            s(values, "id"),
            (maxSize) =>
              format === "mbox"
                ? readMbox(source, mailbox.split("/").filter(Boolean), {
                    // --mailbox puts every message there; without it a Cubby export is placed by the
                    // Mailbox its block names and a Takeout export by labels.
                    exportMailbox: values.mailbox === undefined,
                    gmailLabels: values.mailbox === undefined,
                    maxSize,
                  })
                : readMaildir(source, { maxSize }),
            {
              ...clientOptions,
              progress: stderr,
              ...(runtime.sleep === undefined ? {} : { sleep: runtime.sleep }),
            }
          )
        );
      }
    );
  /** `account move`: a region starts a move, `--cancel` gives one up. */
  const moveCommand = (
    values: Values
  ): Promise<Result<unknown, CliProblem>> => {
    const route = `/admin/accounts/${encoded(values)}/move`;
    if (values.cancel === true) {
      return request({ method: "DELETE", path: route });
    }
    if (values.region === undefined) {
      return Promise.resolve(
        Result.err(invalid("--region or --cancel is required"))
      );
    }
    return moveAccount(
      s(values, "id"),
      s(values, "region"),
      values.detach === true
    );
  };
  const moveAccount = (
    accountId: string,
    region: string,
    detach: boolean
  ): Promise<Result<unknown, CliProblem>> =>
    follow(
      `/admin/accounts/${encodeURIComponent(accountId)}/move`,
      { region },
      detach,
      moveStateOf
    );
  /** `account restore`: one source starts a restore, `--cancel` gives one up. */
  const restoreCommand = (
    values: Values
  ): Promise<Result<unknown, CliProblem>> => {
    const route = `/admin/accounts/${encoded(values)}/restore`;
    if (values.cancel === true) {
      return request({ method: "DELETE", path: route });
    }
    const body = restoreBody(values);
    if (body.isErr()) {
      return Promise.resolve(body);
    }
    return follow(route, body.value, values.detach === true, (value) =>
      restoreStateOf(value, s(values, "id"))
    );
  };
  /**
   * Sends a step route (`directory restore`, `directory switch`) again while it answers `pending`,
   * printing each step's progress on stderr, until it answers its result or a problem. A step
   * another client is running is asked again a second later, up to `STEP_RUNNING_RETRIES` times.
   * The server keeps the position, so a run cut short goes on from it when run again.
   */
  const untilDone = async (
    step: ApiRequest
  ): Promise<Result<unknown, CliProblem>> => {
    const sleep = runtime.sleep ?? pause;
    const tries = { failures: 0, running: 0 };
    let same: string[] = [];
    for (;;) {
      const answer = await request(step);
      if (answer.isErr()) {
        const ms = stepRetry(answer.error, tries, stderr);
        if (ms === null) {
          return answer;
        }
        await sleep(ms);
        continue;
      }
      const value = (answer.value ?? {}) as Record<string, unknown>;
      if (value.pending !== true) {
        return answer;
      }
      const line = stepProgress(value);
      same = same.at(-1) === line ? [...same, line] : [line];
      if (same.length > STEP_REPEATS) {
        return Result.err(noProgress(line, same.length));
      }
      tries.failures = 0;
      tries.running = 0;
      stderr(line);
    }
  };
  /**
   * `directory restore`: `--from` replays into `--into`, a step a request until done, and fails
   * when the replayed tables' digest is not the dump's, after printing the answer; `--cancel`
   * deletes the object.
   */
  const directoryRestore = async (
    values: Values
  ): Promise<Result<unknown, CliProblem>> => {
    const route = "/admin/directory/restore";
    if (values.cancel === true) {
      return values.from === undefined
        ? request({
            body: { into: values.into },
            method: "DELETE",
            path: route,
          })
        : Result.err(invalid("--cancel takes no --from"));
    }
    if (values.from === undefined) {
      return Result.err(invalid("--from or --cancel is required"));
    }
    const single = singleWriteOnly();
    if (single.isErr()) {
      return single;
    }
    const replayed = await untilDone({
      body: { from: values.from, into: values.into },
      method: "POST",
      path: route,
    });
    if (
      replayed.isErr() ||
      (replayed.value as { matches?: unknown } | null)?.matches !== false
    ) {
      return replayed;
    }
    stdout(formatOutput(replayed.value, json));
    return Result.err({
      code: "digestMismatch",
      message:
        "The replayed tables' digest is not the dump's: the replay is not faithful",
      status: 422,
    });
  };
  /**
   * Sends a switch step until the serving Directory is the one it needs (409 `notServing`, or a
   * 5xx while the deploy rolls out), every 5 s for up to 5 minutes, as deploy waits for its version.
   */
  const untilServed = async (
    step: ApiRequest
  ): Promise<Result<unknown, CliProblem>> => {
    const sleep = runtime.sleep ?? pause;
    for (let attempt = 1; ; attempt += 1) {
      const answer = await request(step);
      if (
        answer.isOk() ||
        attempt >= 60 ||
        !(
          answer.error.code === "notServing" ||
          answer.error.code === "switchRunning" ||
          answer.error.status >= 500
        )
      ) {
        return answer;
      }
      if (attempt === 1) {
        stderr(`Waiting for the serving Directory: ${answer.error.message}`);
      }
      await sleep(5000);
    }
  };
  /**
   * `directory switch`: freezes the live Directory, then switches it into --into (snapshot,
   * replay, checks, post-steps); --activate and --rollback wait for the deploy their step needs.
   */
  const directorySwitch = async (
    values: Values
  ): Promise<Result<unknown, CliProblem>> => {
    const into = s(values, "into");
    if (values.activate === true && values.rollback === true) {
      return Result.err(
        invalid("--activate and --rollback exclude each other")
      );
    }
    if (values.activate === true) {
      return untilServed({
        body: { into },
        method: "POST",
        path: "/admin/directory/activate",
      });
    }
    if (values.rollback === true) {
      return untilServed({
        body: { into },
        method: "DELETE",
        path: "/admin/directory/freeze",
      });
    }
    const ready = await switchPreflight(into);
    if (ready.isErr()) {
      return ready;
    }
    if (ready.value !== "resume") {
      const frozen = await request({
        body: {},
        method: "POST",
        path: "/admin/directory/freeze",
      });
      if (frozen.isErr()) {
        return frozen;
      }
    }
    const switched = await untilDone({
      body: { into },
      method: "POST",
      path: "/admin/directory/switch",
    });
    if (switched.isErr()) {
      stderr(switchFailureHint(switched.error, into));
    }
    return switched;
  };
  /**
   * Refuses a switch the CLI cannot start: with a fixed idempotency key, which would answer every
   * step with the first's answer, or one the serving Directory refuses (`switchRefusal`). A
   * freeze left by a switch into the same target answers `resume`: that switch goes on from its
   * last step.
   */
  const switchPreflight = async (
    into: string
  ): Promise<Result<"start" | "resume", CliProblem>> => {
    const single = singleWriteOnly();
    if (single.isErr()) {
      return single;
    }
    const read = await request({ method: "GET", path: "/admin/directory" });
    if (read.isErr()) {
      return read;
    }
    const state = (read.value ?? {}) as DirectoryState;
    if (state.frozen === true && state.switching === into) {
      stderr(`Resuming the switch into ${into}`);
      return Result.ok("resume");
    }
    const message = switchRefusal(state, into);
    return message === null
      ? Result.ok("start")
      : Result.err({ code: "switchRefused", message, status: 409 });
  };
  /** A followed command's end: its last line when it carries one, then its result. */
  const ended = (
    state: MoveLine,
    value: unknown
  ): Result<unknown, CliProblem> => {
    if (state.final) {
      stderr(state.line);
    }
    return moveOutcome(state, value);
  };
  /**
   * Starts a move or restore and, unless detached, follows it until it ends (a commit's grace, a
   * recovery's end, or a failure), printing each change of phase and progress to stderr.
   */
  const follow = async (
    route: string,
    body: Values,
    detach: boolean,
    stateOf: (value: unknown) => MoveLine
  ): Promise<Result<unknown, CliProblem>> => {
    const started = await request({ body, method: "POST", path: route });
    if (started.isErr() || detach) {
      return started;
    }
    const sleep = runtime.sleep ?? pause;
    let last = "";
    let current: unknown = started.value;
    for (;;) {
      const state = stateOf(current);
      if (state.ended) {
        return ended(state, current);
      }
      if (state.line !== last) {
        stderr(state.line);
        last = state.line;
      }
      // oxlint-disable-next-line no-await-in-loop -- one status read every two seconds
      await sleep(2000);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const read = await request({ method: "GET", path: route });
      if (read.isErr()) {
        return read;
      }
      current = read.value;
    }
  };
  /**
   * `address mobileconfig`: checks the Address exists, reads `mail.host` and canonicalHost from the
   * settings (refused while either is unset or a switch is off) and writes the profile to a new file.
   */
  const appleProfile = async (
    values: Values
  ): Promise<Result<unknown, CliProblem>> => {
    const address = s(values, "address");
    const found = await request({
      method: "GET",
      path: `/admin/addresses/${encodeURIComponent(address)}`,
    });
    if (found.isErr()) {
      return found;
    }
    const settings = await request({ method: "GET", path: "/admin/settings" });
    if (settings.isErr()) {
      return settings;
    }
    const target = profileHosts(settings.value);
    if (target.isErr()) {
      return target;
    }
    const hosts = target.value;
    const password =
      values["password-stdin"] === true
        ? await (runtime.readStdin ?? readStdin)()
        : undefined;
    if (password === "") {
      return Result.err(invalid("--password-stdin read an empty password"));
    }
    const out = s(values, "out");
    // `wx`: never replace a file, which may be another profile holding a password.
    const failure = await writeFile(
      out,
      mobileconfig({ address, hosts, password }),
      { flag: "wx", mode: 0o600 }
    )
      .then(() => null)
      .catch((error: NodeJS.ErrnoException) =>
        error.code === "EEXIST"
          ? `${out} already exists; it is never replaced`
          : `Cannot create ${out}: ${error.code ?? error.message}`
      );
    if (failure !== null) {
      return Result.err(invalid(failure));
    }
    return Result.ok({
      address,
      carddavHost: hosts.dav,
      host: hosts.mail,
      out,
      passwordEmbedded: password !== undefined,
    });
  };
  const main = defineCommand({
    args: globals,
    meta: {
      description: "Cubby administration",
      name: "cubby",
      version: rootPackage.version,
    },
    subCommands: {
      account: group({
        ...crud(
          "accounts",
          { name: field(text, true), ...displayName, ...placement },
          placementTip
        ),
        backup: accountAction("backup"),
        backups: http("List an Account's backups", id, (values) => ({
          method: "GET",
          path: `/admin/accounts/${encoded(values)}/backups`,
        })),
        "canary-headers": command(
          "Send the header-allowlist canary from --from, an Identity of the Account, to --to (both on the deployment's own Domains) and report whether Email Sending refused its headers (E_HEADER_NOT_ALLOWED); fails when it did",
          { ...id, from: field(text, true), to: field(text, true) },
          async (values) => {
            const single = singleWriteOnly();
            if (single.isErr()) {
              return single;
            }
            const domains = await request({
              method: "GET",
              path: "/admin/domains",
            });
            if (domains.isErr()) {
              return domains;
            }
            const names = z
              .array(z.object({ name: text }))
              .safeParse(domains.value);
            if (!names.success) {
              return Result.err({
                code: "invalidResponse",
                message: "Invalid Domain list",
                status: 502,
              });
            }
            const session = await connect("many");
            if (session.isErr()) {
              return session;
            }
            return headerCanary(
              session.value.profile,
              s(values, "id"),
              {
                from: s(values, "from"),
                ownDomains: names.data.map((domain) =>
                  domain.name.replace(/\.$/u, "")
                ),
                to: s(values, "to"),
              },
              {
                ...clientOptions,
                ...(runtime.sleep === undefined
                  ? {}
                  : { sleep: runtime.sleep }),
              }
            );
          }
        ),
        export: command(
          "Export an Account's mail through JMAP into --out, a new or empty directory: one mbox file (default) or Maildir folder per Mailbox. --mailbox <path>, repeatable, exports only those Mailboxes. --contacts exports the AddressBooks instead, one vCard 4.0 file per AddressBook",
          {
            ...id,
            contacts: flag(),
            format: optional(z.enum(["mbox", "maildir"])),
            mailbox: optional(),
            out: field(),
          },
          async (values) => {
            const contacts = values.contacts === true;
            if (
              contacts &&
              (values.format !== undefined || values.mailbox !== undefined)
            ) {
              return Result.err(
                invalid(
                  "--contacts exports no mail; leave out --format and --mailbox"
                )
              );
            }
            const session = await connect("many");
            if (session.isErr()) {
              return session;
            }
            const jmap = {
              ...clientOptions,
              progress: stderr,
              ...(runtime.sleep === undefined ? {} : { sleep: runtime.sleep }),
            };
            return contacts
              ? exportContacts(
                  session.value.profile,
                  s(values, "id"),
                  s(values, "out"),
                  jmap
                )
              : exportAccount(
                  session.value.profile,
                  s(values, "id"),
                  {
                    format: (values.format ?? "mbox") as ExportFormat,
                    mailboxes: repeated("mailbox"),
                    out: s(values, "out"),
                  },
                  jmap
                );
          }
        ),
        hold: accountAction("hold"),
        import: group({
          cancel: http(
            "Cancel a server-side IMAP import; its stored password is deleted",
            { ...id, "import-id": field() },
            (values) => ({
              body: { importId: values["import-id"] },
              method: "POST",
              path: `/admin/accounts/${encoded(values)}/import/cancel`,
            })
          ),
          start: command(
            `Start a server-side IMAP import (implicit TLS on port 993). The password comes from ${IMPORT_PASSWORD_ENV}, standard input with --password-stdin, or a prompt; never from an argument`,
            { ...id, ...importStart, "password-stdin": flag() },
            async (values) => {
              const password = await importPassword(values);
              if (password.isErr()) {
                return password;
              }
              return request({
                body: {
                  ...bodyFields(values, importStart),
                  password: password.value,
                },
                method: "POST",
                path: `/admin/accounts/${encoded(values)}/import/start`,
              });
            }
          ),
          status: http(
            "Read the Account's Import objects: status, progress per folder and the last error",
            id,
            (values) => ({
              body: {},
              method: "POST",
              path: `/admin/accounts/${encoded(values)}/import/status`,
            })
          ),
        }),
        "import-contacts": command(
          "Import a vCard file (3.0 or 4.0, one or many cards) through JMAP ContactCard/set into the default AddressBook, or the one --address-book names. A card whose uid the Account already has counts as a duplicate",
          { ...id, "address-book": optional(), path: field(text, true) },
          async (values) => {
            const session = await connectForWrites();
            if (session.isErr()) {
              return session;
            }
            return failing(
              await importContacts(
                session.value.profile,
                s(values, "id"),
                s(values, "path"),
                values["address-book"] as string | undefined,
                {
                  ...clientOptions,
                  progress: stderr,
                  ...(runtime.sleep === undefined
                    ? {}
                    : { sleep: runtime.sleep }),
                }
              )
            );
          }
        ),
        move: command(
          "Move an Account to a new Durable Object in --region (a location hint, or auto for where most of its requests enter): copy, check and repoint. Waits for the commit unless --detach; --cancel gives up a move before its commit",
          {
            ...id,
            cancel: flag(),
            detach: flag(),
            region: optional(z.union([location, z.literal("auto")])),
          },
          (values) => moveCommand(values)
        ),
        "push-maildir": push("maildir"),
        "push-mbox": push("mbox"),
        restore: command(
          "Restore an Account: --from <day> builds a new object from that day's backup (with --recover-newer, newer inbound mail goes back into the Inbox); --at <time> or --bookmark <b> recovers its current object to a point in time; --undo returns to the object a restore replaced, within its 24-hour grace. Waits unless --detach; --cancel gives one up before its commit",
          {
            ...id,
            at: optional(instant),
            bookmark: optional(),
            cancel: flag(),
            detach: flag(),
            from: optional(date),
            "recover-newer": flag(),
            undo: flag(),
          },
          (values) => restoreCommand(values)
        ),
        suspend: accountAction("suspend"),
        trace: group({
          ...Object.fromEntries(
            ["on", "off"].map((mode) => [
              mode,
              accountAction("trace", {}, () => ({ enabled: mode === "on" })),
            ])
          ),
          get: command(
            "Download a UTC day's message trace (--date YYYY-MM-DD, today by default) as NDJSON, to stdout or into --out, a new file",
            { ...id, date: optional(date), out: optional() },
            async (values) => {
              const trace = await request({
                accept: "application/x-ndjson",
                method: "GET",
                path: `/admin/accounts/${encoded(values)}/trace`,
                query: { date: values.date as string | undefined },
              });
              if (trace.isErr()) {
                return trace;
              }
              const body = trace.value as string;
              if (values.out === undefined) {
                // stdout ends each write with a newline, as every line of the trace ends.
                if (body) {
                  stdout(body.replace(/\n$/u, ""));
                }
                return Result.ok(PRINTED);
              }
              const out = s(values, "out");
              // 0600, as a trace records an Account's activity; `wx` never replaces a file.
              const failure = await writeFile(out, body, {
                flag: "wx",
                mode: 0o600,
              })
                .then(() => null)
                .catch((error: NodeJS.ErrnoException) =>
                  error.code === "EEXIST"
                    ? `${out} already exists; it is never replaced`
                    : `Cannot create ${out}: ${error.code ?? error.message}`
                );
              return failure === null
                ? Result.ok({ bytes: Buffer.byteLength(body), out })
                : Result.err(invalid(failure));
            }
          ),
        }),
        undelete: accountAction("undelete"),
        unhold: accountAction("unhold"),
        unsuspend: accountAction(
          "unsuspend",
          { "revoke-app-passwords": flag() },
          (values) => ({
            revokeAppPasswords: values["revoke-app-passwords"] ?? false,
          })
        ),
      }),
      address: group({
        create: http(
          "Create Address",
          { address: field(z.email(), true), ...account },
          (values) => ({
            body: { accountId: values["account-id"], address: values.address },
            method: "POST",
            path: "/admin/addresses",
          })
        ),
        delete: http(
          "Delete Address",
          { address: field(z.email(), true) },
          (values) => ({
            method: "DELETE",
            path: `/admin/addresses/${encoded(values, "address")}`,
          })
        ),
        list: http("List Addresses", addressFilters, (values) => ({
          method: "GET",
          path: "/admin/addresses",
          query: queryFields(values, addressFilters),
        })),
        mobileconfig: command(
          "Write an unsigned Apple configuration profile (.mobileconfig) to --out for an Address: IMAP on 993 and SMTP on 465 with TLS at mail.host, which must be set, with imap.enabled and smtp.enabled on, and CardDAV and CalDAV on 443 at canonicalHost. The device asks for the app password while installing; --password-stdin embeds one in clear instead",
          {
            address: field(z.email(), true),
            out: field(),
            "password-stdin": flag(),
          },
          appleProfile
        ),
        move: http(
          "Move Address",
          { address: field(z.email(), true), ...account },
          (values) => ({
            body: { accountId: values["account-id"] },
            method: "POST",
            path: `/admin/addresses/${encoded(values, "address")}/move`,
          })
        ),
      }),
      "app-password": group({
        create: command(
          "Create app password; secret returned once. --read-only makes it read every Account it reaches; --account <id>, repeatable, limits it to those Accounts; --allow <names>, comma-separated and naming read, restricts it to those Permissions, and --allow mail:send alone to SMTP submission. None changes later: revoke and create another",
          {
            account: optional(),
            allow: optional(),
            label: field(text, true),
            "read-only": flag(),
            ...optionalUser,
            ...save,
          },
          async (values) => {
            const userId = requireUser(values);
            if (userId.isErr()) {
              return userId;
            }
            if (values.allow !== undefined && values["read-only"] === true) {
              return Result.err(
                invalid("--read-only and --allow cannot both be given")
              );
            }
            const session = await connect();
            if (session.isErr()) {
              return session;
            }
            const accountIds = repeated("account");
            const response = await session.value.client.request({
              body: {
                label: values.label,
                userId: userId.value,
                ...(values["read-only"] === true ? { readOnly: true } : {}),
                ...(accountIds.length > 0 ? { accountIds } : {}),
                ...(values.allow === undefined
                  ? {}
                  : { allow: s(values, "allow").split(",") }),
              },
              method: "POST",
              path: "/admin/app-passwords",
            });
            return reveal(response, values, session.value.profile.url);
          }
        ),
        delete: http("Revoke app password", id, (values) => ({
          method: "DELETE",
          path: `/admin/app-passwords/${encoded(values)}`,
        })),
        list: command("List app passwords", optionalUser, (values) => {
          const userId = requireUser(values);
          return userId.isErr()
            ? Promise.resolve(userId)
            : request({
                method: "GET",
                path: "/admin/app-passwords",
                query: { userId: userId.value },
              });
        }),
      }),
      audit: group({
        list: http(
          "List audit records; since/until are epoch milliseconds",
          auditFields,
          (values) => ({
            method: "GET",
            path: "/admin/audit",
            query: queryFields(values, auditFields),
          })
        ),
      }),
      dev: group({
        seed: command(
          "Seed a local server from a fixture file",
          { file: field(text, true) },
          (values) => seed(s(values, "file"), env, clientOptions)
        ),
      }),
      directory: group({
        restore: command(
          "Replay a Directory backup: --from <day or snapshot key> --into <name> rebuilds that Directory in a new object of that name, never the live one, and prints its digests and what the live Directory changed since, exiting non-zero when the digests differ (a step a request, with its progress on stderr; run it again to go on after an interruption); --into <name> --cancel deletes that object",
          { cancel: flag(), from: optional(text), into: field(text) },
          (values) => directoryRestore(values)
        ),
        status: http(
          "Show the serving Directory object: the name its build calls live, its id, and whether it is frozen or awaits activation",
          {},
          () => ({ method: "GET", path: "/admin/directory" })
        ),
        switch: command(
          "Switch the live Directory to a new object: --into <name> freezes it (writes answer 503), snapshots it, replays the snapshot into <name>, checks it and raises its id marks, then prints the DIRECTORY_NAME change to deploy (a step a request, with its progress on stderr; run it again to go on after an interruption); after that deploy, --into <name> --activate makes <name> take writes and pushes every Account its settings; --into <name> --rollback, after a deploy back, unfreezes the former Directory. Both wait up to 5 minutes for the deploy to roll out",
          { activate: flag(), into: field(text), rollback: flag() },
          (values) => directorySwitch(values),
          switchNotice
        ),
      }),
      doctor: command(
        "Check token, Domains, alerts, placement hints, suspended Accounts and infrastructure",
        { ...infraFields, env: optional(environmentName) },
        async (values) => {
          const session = await connectForWrites();
          if (session.isErr()) {
            return session;
          }
          // The environment comes from --env or the selected profile's name, never from other variables.
          const environment =
            (values.env as Environment | undefined) ??
            (isEnvironment(session.value.profile.name)
              ? session.value.profile.name
              : undefined);
          const health = await doctor(
            session.value.client,
            environment,
            environment === undefined
              ? () =>
                  Promise.resolve(
                    Result.err(
                      invalid(
                        "Pass --env or select a profile named staging or production to check infrastructure"
                      )
                    )
                  )
              : () => infra(values, false, environment)
          );
          if (!health.healthy) {
            code = 1;
          }
          return Result.ok(health);
        }
      ),
      domain: group({
        add: http(
          "Plan or apply a Domain",
          { apply: flag(), name: field(text, true) },
          (values) => ({
            body: { apply: values.apply ?? false, name: values.name },
            method: "POST",
            path: "/admin/domains",
          })
        ),
        check: domainAction("check"),
        "check-token": domainAction("check-token"),
        list: http("List Domains", {}, () => ({
          method: "GET",
          path: "/admin/domains",
        })),
        remove: domainAction("remove"),
        "set-catch-all": domainAction(
          "catch-all",
          { "account-id": field() },
          (values) => ({
            accountId:
              values["account-id"] === "null" ? null : values["account-id"],
          })
        ),
      }),
      grant: group({
        create: http("Create Grant", grantFields, (values) => ({
          body: bodyFields(values, grantFields),
          method: "POST",
          path: "/admin/grants",
        })),
        delete: http("Delete Grant", { ...id, ...grantIdentity }, (values) => ({
          body: bodyFields(values, grantIdentity),
          method: "DELETE",
          path: `/admin/grants/${encoded(values)}`,
        })),
        list: http("List Grants", filters, (values) => ({
          method: "GET",
          path: "/admin/grants",
          query: queryFields(values, filters),
        })),
        patch: http("Patch Grant", { ...id, ...grantFields }, (values) => ({
          body: bodyFields(values, grantFields),
          method: "PATCH",
          path: `/admin/grants/${encoded(values)}`,
        })),
      }),
      identity: group({
        create: command(
          "Create a sending Identity over JMAP as the selected credential, on --account-id or the credential's primary Account. --email defaults to the credential's own address there and must be an Address of the Account; the credential needs the admin Role on it, as an Agent has on its own",
          identityCreate,
          async (values) => {
            const session = await connectForWrites();
            if (session.isErr()) {
              return session;
            }
            return createIdentity(
              session.value.profile,
              bodyFields(values, identityCreate),
              clientOptions
            );
          }
        ),
        list: command(
          "List the sending Identities of --account-id, or of the selected credential's primary Account, over JMAP",
          { "account-id": filters["account-id"] as Field },
          async (values) => {
            const session = await connect("many");
            if (session.isErr()) {
              return session;
            }
            return listIdentities(
              session.value.profile,
              values["account-id"] as string | undefined,
              clientOptions
            );
          }
        ),
      }),
      mcp: defineCommand({
        args: globals,
        meta: {
          description:
            "Run a local MCP server on stdin and stdout that uses Cubby over JMAP as the selected credential, ideally an Agent's app password (packages/cli/README.md)",
        },
        run: async () => {
          const session = await connectForWrites();
          if (session.isErr()) {
            report(session);
            return;
          }
          const server = await mcpServer(session.value.profile, {
            ...clientOptions,
            progress: stderr,
            ...(runtime.sleep === undefined ? {} : { sleep: runtime.sleep }),
          });
          if (server.isErr()) {
            report(server);
            return;
          }
          await serveStdio(server.value);
        },
      }),
      metrics: http(
        "Query metrics view",
        { since: optional(), until: optional(), view: optional() },
        (values) => ({
          method: "GET",
          path: "/admin/metrics",
          query: queryFields(values, {
            since: optional(),
            until: optional(),
            view: optional(),
          }),
        })
      ),
      relay: group({
        deploy: command(
          "Put the TLS relay on --ssh <user@host> with Docker Compose, add or update the --mail-host route, wait for its certificate and probe 993 and 465 (packages/cli/README.md)",
          relayFields,
          relayDeploy
        ),
      }),
      settings: group({
        get: http("Read settings", {}, () => ({
          method: "GET",
          path: "/admin/settings",
        })),
        patch: http(
          'Patch dotted settings with --data \'{"deployment.version":"v1"}\'',
          patch,
          (values) => ({
            body: values.data,
            method: "PATCH",
            path: "/admin/settings",
          })
        ),
      }),
      setup: {
        ...bootstrap,
        args: Object.fromEntries(
          Object.entries(bootstrap.args as ArgsDef).map(([name, argument]) => [
            name,
            { ...argument, required: false },
          ])
        ),
        run: async (context) => {
          if (context.rawArgs[0] !== "infra") {
            await bootstrap.run?.(context);
          }
        },
        subCommands: {
          infra: command(
            "Provision infrastructure",
            { ...infraFields, location: optional(location) },
            async (values) => {
              const single = singleWriteOnly();
              if (single.isErr()) {
                return single;
              }
              const result = await infra(
                values,
                true,
                values.env as Environment
              );
              if (
                result.isOk() &&
                result.value.resources.some(
                  (item) =>
                    ![...HEALTHY_INFRA_STATUSES, "created", "updated"].includes(
                      item.status
                    )
                )
              ) {
                code = 1;
              }
              return result;
            }
          ),
        },
      },
      "object-share": group({
        delete: http(
          "Revoke an Object share (a Mailbox, Calendar or Address book shared with another User) and tell the sharee; --principal-id is the sharee's Personal Account id",
          {
            ...account,
            kind: field(z.enum(["AddressBook", "Calendar", "Mailbox"])),
            "object-id": { ...field(), target: "objectId" },
            "principal-id": { ...field(), target: "principalId" },
          },
          (values) => ({
            method: "DELETE",
            path: `/admin/object-shares/${encoded(values, "account-id")}`,
            query: {
              kind: s(values, "kind"),
              objectId: s(values, "object-id"),
              principalId: s(values, "principal-id"),
            },
          })
        ),
        list: http("List an Account's Object shares", account, (values) => ({
          method: "GET",
          path: "/admin/object-shares",
          query: { accountId: s(values, "account-id") },
        })),
      }),
      share: group({
        delete: http("Delete Share", { ...id, ...account }, (values) => ({
          method: "DELETE",
          path: `/admin/shares/${encoded(values)}`,
          query: { accountId: s(values, "account-id") },
        })),
        list: http("List Shares", account, (values) => ({
          method: "GET",
          path: "/admin/shares",
          query: { accountId: s(values, "account-id") },
        })),
      }),
      user: group(
        crud(
          "users",
          {
            address: field(z.email(), true),
            ...displayName,
            ...placement,
            "external-identity": {
              ...optional(z.email()),
              target: "externalIdentity",
            },
            "is-operator": { ...flag(), target: "isOperator" },
            kind: optional(z.enum(["human", "agent"])),
          },
          placementTip
        )
      ),
    },
  });
  try {
    // oxlint-disable-next-line unicorn/prefer-ternary -- dispatch calls are easier to read separately
    if (args.includes("--help") || args.includes("-h") || args.length === 0) {
      stdout(await commandHelp(main, args));
    } else if (args.length === 1 && args[0] === "--version") {
      stdout(rootPackage.version);
    } else {
      await runCommand(main, { rawArgs: args });
    }
  } catch (error) {
    const usage =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      (error.code.startsWith("E_") || error.code === "EARG");
    code = usage ? 2 : 1;
    // Faults may contain credentials or request bodies. Never dump them to the terminal.
    const message = usage
      ? "Invalid command. Use --help for usage."
      : "CLI operation failed. Check connectivity, file access, and server availability.";
    stderr(
      json
        ? JSON.stringify({
            code: usage ? "invalidArguments" : "operationFailed",
            message,
          })
        : message
    );
  }
  return code;
};

const unhintedAccount = z.object({
  id: z.string(),
  locationHint: z.null(),
});

/**
 * After `user create` or `account create` without `--location`: where the new Account's Durable
 * Object will be created, when the server recorded no hint for it (no `placement.defaultLocationHint`
 * either). A User's first use may be inbound mail, which enters near the sender's server.
 */
const placementTip: Notice = (values, value) => {
  if (values.location !== undefined) {
    return null;
  }
  const personal = z.object({ account: unhintedAccount }).safeParse(value);
  const created = personal.success
    ? personal.data.account
    : unhintedAccount.safeParse(value).data;
  if (created === undefined) {
    return null;
  }
  const move = `cubby account move ${formatOutput(created.id)} --region <region>`;
  return personal.success
    ? `Tip: ${formatOutput(values.address)}'s mailbox is created where it is first used: the first sign-in or the first inbound mail, which places it near the sending server.
Ask the user to sign in before mail is sent to the address, or fix its region now with \`${move}\` (see "Placement and routing" in the CLI README).`
    : `Tip: Shared Account ${formatOutput(values.name)} is created where it is first used, by whoever opens it first or by its first inbound mail.
To fix its region now: \`${move}\` (see "Placement and routing" in the CLI README).`;
};

/** The body of `account restore`: its one source, or why the flags name none or several. */
const restoreBody = (values: Values): Result<Values, CliProblem> => {
  const sources = ["from", "at", "bookmark", "undo"].filter(
    (key) => values[key] !== undefined
  );
  if (sources.length !== 1) {
    return Result.err(
      invalid("Give one of --from, --at, --bookmark, --undo or --cancel")
    );
  }
  if (
    values["recover-newer"] === true &&
    values.from === undefined &&
    values.undo !== true
  ) {
    return Result.err(invalid("--recover-newer goes with --from or --undo"));
  }
  const [source = ""] = sources;
  return Result.ok({
    [source]: values[source],
    ...(values["recover-newer"] === true ? { recoverNewer: true } : {}),
  });
};

/** After a switch, the deploy that activates it and the way back. */
const switchNotice: Notice = (values, value) => {
  if (values.activate === true || values.rollback === true) {
    return null;
  }
  const into = s(values, "into");
  const environment = String(
    (value as { environment?: unknown } | null)?.environment ?? "<env>"
  );
  return [
    `Next: in packages/worker/environments/${environment}.jsonc set "DIRECTORY_NAME": "${into}" in vars, deploy with \`bun run deploy --env ${environment}\`, then run \`cubby directory switch --into ${into} --activate\`.`,
    `To go back before activating: remove DIRECTORY_NAME again, deploy, then run \`cubby directory switch --into ${into} --rollback\`.`,
  ].join("\n");
};

/**
 * How long a step command waits before it sends a failed step again, counting the try in `tries`,
 * or null to stop: a second for a step another client runs; a backoff for a transient failure (a
 * stalled R2 read, a 5xx, a network error, which the client answers as 502 or 504), said on stderr.
 */
const stepRetry = (
  problem: CliProblem,
  tries: { failures: number; running: number },
  stderr: (line: string) => void
): number | null => {
  if (problem.code === "replayRunning" || problem.code === "switchRunning") {
    if (tries.running >= STEP_RUNNING_RETRIES) {
      return null;
    }
    tries.running += 1;
    return RUNNING_WAIT_MS;
  }
  const transient =
    problem.status >= 500 ||
    (problem.code === "replayFailed" && problem.message.includes("r2Stalled"));
  if (!transient || tries.failures >= STEP_FAILURE_RETRIES) {
    return null;
  }
  const ms = 2000 * 2 ** tries.failures;
  tries.failures += 1;
  stderr(`Retrying in ${ms / 1000} s: ${problem.message}`);
  return ms;
};

/** A step command's end when its steps stop advancing: `times` answers in a row with `line`. */
const noProgress = (line: string, times: number): CliProblem => ({
  code: "noProgress",
  message: `The step answered the same progress ${times} times (${line}); run the command again, or report it`,
  status: 500,
});

/** One line of a step command's progress: its phase, its frames and the rows counted so far. */
const stepProgress = (value: Record<string, unknown>): string => {
  const of = typeof value.frames === "number" ? ` of ${value.frames}` : "";
  const rows = typeof value.rows === "number" ? `, ${value.rows} rows` : "";
  return `${String(value.phase)}: frame ${String(value.frame ?? 0)}${of}${rows}`;
};

/** `GET /admin/directory`'s answer, as the switch reads it. */
interface DirectoryState {
  name?: unknown;
  frozen?: unknown;
  awaitingActivation?: unknown;
  switching?: unknown;
}

/**
 * Why the serving Directory cannot start a switch into `into`: it is `into`, it is a target
 * awaiting activation, or it is frozen by another switch or by none; null when it can.
 */
const switchRefusal = (state: DirectoryState, into: string): string | null => {
  const name = String(state.name);
  if (state.name === into) {
    return `${into} is already the live Directory`;
  }
  if (state.awaitingActivation === true) {
    return `The serving Directory ${name} is a switch's target awaiting activation: run \`cubby directory switch --into ${name} --activate\`, or roll that switch back`;
  }
  if (state.frozen !== true) {
    return null;
  }
  // Nothing tells a freeze by an earlier run of this command whose first switch step never
  // arrived from another switch's freeze before its first step.
  return state.switching === null
    ? `The serving Directory ${name} is frozen with no switch under way. If an earlier run of this command froze it, unfreeze it with \`cubby directory switch --into ${into} --rollback\` and run the switch again; if another switch froze it, let that switch go on`
    : `The serving Directory ${name} is already frozen by another switch: finish it, or unfreeze ${name} with \`cubby directory switch --into <that switch's target> --rollback\`, which is safe while that target was never activated`;
};

/** A replay step's failure when its dump was deleted under it (the server's `backupUnreadable:missing`). */
const DUMP_GONE = "backupUnreadable:missing";

/** What to do after a switch step failed with `problem`, the live Directory still frozen. */
const switchFailureHint = (problem: CliProblem, into: string): string => {
  const recover = `unfreeze it with \`cubby directory switch --into ${into} --rollback\` (no deploy is needed: nothing names ${into})`;
  const remove = `\`cubby directory restore --into ${into} --cancel\``;
  // The server keeps a refused check, and a snapshot deleted under the replay stays gone, so a
  // rerun would only answer the same.
  return problem.code === "switchRefused" || problem.message.includes(DUMP_GONE)
    ? `The live Directory stays frozen and ${into} is not live. The switch cannot go on: ${recover}, delete ${into} with ${remove}, and switch again.`
    : `The live Directory stays frozen and ${into} is not live. Run this command again to go on from the switch's last step, or ${recover}, then delete ${into} with ${remove} before another switch.`;
};

/** Waits between two reads of a move's status. */
const pause = async (ms: number): Promise<void> => {
  await delay(ms);
};

/**
 * `setup infra --location`'s R2 location hint. A bucket's location is fixed when it is created, so
 * production must name it; R2 has no location in some Durable Object regions.
 */
const bucketLocationHint = (
  hint: string | undefined,
  required: boolean
): Result<{ locationHint?: string }, CliProblem> => {
  if (hint === undefined) {
    return required
      ? Result.err(
          invalid(
            "setup infra --env production requires --location, the DIRECTORY_LOCATION_HINT of production: a new bucket's location never changes"
          )
        )
      : Result.ok({});
  }
  const locationHint = R2_LOCATIONS[hint];
  return locationHint === undefined
    ? Result.err(
        invalid(
          `R2 has no location in ${hint}; pass the nearest of ${[...new Set(Object.values(R2_LOCATIONS))].join(", ")}`
        )
      )
    : Result.ok({ locationHint });
};

const seed = async (
  file: string,
  env: NodeJS.ProcessEnv,
  options: { fetch?: typeof fetch; timeoutMs: number }
): Promise<Result<unknown, CliProblem>> => {
  const url = env.CUBBY_URL ?? "http://localhost:8787";
  if (!isLoopback(new URL(url).hostname)) {
    return Result.err(invalid("dev seed only accepts a loopback server"));
  }
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, "utf-8"));
  } catch {
    return Result.err(invalid("Cannot read fixtures JSON"));
  }
  const parsed = z
    .object({
      account: z.object({ name: text }).passthrough(),
      setup: z
        .object({
          accessAudience: text,
          accessCertsUrl: z.url(),
          address: z.email(),
          canonicalHost: text,
          domain: text,
        })
        .passthrough(),
      users: z.array(z.object({ address: z.email() }).passthrough()).length(2),
    })
    .safeParse(data);
  if (!parsed.success) {
    return Result.err(
      invalid(
        "Fixtures require setup, exactly two users, and one shared account"
      )
    );
  }
  if (!env.BOOTSTRAP_TOKEN) {
    return Result.err(invalid("Set BOOTSTRAP_TOKEN"));
  }
  return createClient({ token: env.BOOTSTRAP_TOKEN, url }, options).request({
    body: parsed.data,
    method: "POST",
    path: "/admin/dev/seed",
  });
};
