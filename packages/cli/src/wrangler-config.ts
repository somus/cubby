// The deployable Wrangler configs, rendered from the local one in packages/worker so that no
// binding is copied by hand. `packages/worker/wrangler.jsonc` (ENVIRONMENT `dev`) is the one source
// of bindings; a deployed environment takes its resource names from the convention `setup infra`
// provisions (`cubby-<env>`, `cubby-<env>-<queue>`, dataset `cubby_<env>`) and the rest from an
// overlay: the repository root's `wrangler.jsonc` (the Deploy to Cloudflare button's) from
// BUTTON_OVERLAY, an Operator's own environment from the private
// `packages/worker/environments/<env>.jsonc`.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

type Config = Record<string, unknown>;

const isRecord = (value: unknown): value is Config =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses JSON with `//` and `/* *\/` comments and trailing commas, as Wrangler reads `.jsonc`. */
export const parseJsonc = (text: string): unknown => {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '"') {
      const end = /"(?:[^"\\]|\\.)*"/uy;
      end.lastIndex = index;
      const string = end.exec(text)?.[0] ?? char;
      out += string;
      index += string.length;
    } else if (text.startsWith("//", index)) {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline;
    } else if (text.startsWith("/*", index)) {
      const close = text.indexOf("*/", index + 2);
      index = close === -1 ? text.length : close + 2;
    } else {
      out += char;
      index += 1;
    }
  }
  return JSON.parse(out.replaceAll(/,(?=\s*[\]}])/gu, ""));
};

/** A binding's identity in an array: its `binding` or `name`. */
const keyOf = (item: unknown): unknown =>
  isRecord(item) ? (item.binding ?? item.name) : undefined;

/**
 * Objects merge key by key; an array of bindings merges by binding name, adding the overlay's new
 * ones, so an overlay can change a namespace id or add `MAIL_REPLICA` but never drop a binding;
 * anything else (routes, a scalar) is replaced.
 */
const merge = (base: unknown, over: unknown): unknown => {
  if (
    Array.isArray(base) &&
    Array.isArray(over) &&
    [...base, ...over].every((item) => typeof keyOf(item) === "string")
  ) {
    const kept = base.map((item) => {
      const match = over.find((entry) => keyOf(entry) === keyOf(item));
      return match === undefined ? item : merge(item, match);
    });
    const added = over.filter(
      (entry) => !base.some((item) => keyOf(item) === keyOf(entry))
    );
    return [...kept, ...added];
  }
  if (isRecord(base) && isRecord(over)) {
    const merged: Config = { ...base };
    for (const [key, value] of Object.entries(over)) {
      merged[key] = merge(base[key], value);
    }
    return merged;
  }
  return over;
};

const LOCAL_PREFIX = "cubby-dev";

/** `cubby-dev-delivery-retry` in environment `staging` is `cubby-staging-delivery-retry`. */
const renamed = (name: string, env: string): string => {
  if (name !== LOCAL_PREFIX && !name.startsWith(`${LOCAL_PREFIX}-`)) {
    throw new Error(`${name} does not follow the ${LOCAL_PREFIX} convention`);
  }
  return `cubby-${env}${name.slice(LOCAL_PREFIX.length)}`;
};

interface Queues {
  producers: { queue: string }[];
  consumers: { queue: string; dead_letter_queue?: string }[];
}

/** The Cubby Worker of environment `env`: `base` renamed by convention, then `overlay`. */
export const renderWorkerConfig = (
  base: Config,
  env: string,
  overlay: Config,
  main: string
): Config => {
  const { $schema: _schema, ...local } = base;
  const queues = base.queues as Queues;
  const { bridge: _bridge, ...own } = overlay;
  const config = merge(
    {
      ...local,
      analytics_engine_datasets: (
        base.analytics_engine_datasets as Config[]
      ).map((dataset) => ({ ...dataset, dataset: `cubby_${env}` })),
      main,
      queues: {
        consumers: queues.consumers.map((consumer) => ({
          ...consumer,
          queue: renamed(consumer.queue, env),
          ...(consumer.dead_letter_queue === undefined
            ? {}
            : { dead_letter_queue: renamed(consumer.dead_letter_queue, env) }),
        })),
        producers: queues.producers.map((producer) => ({
          ...producer,
          queue: renamed(producer.queue, env),
        })),
      },
      r2_buckets: (base.r2_buckets as { bucket_name: string }[]).map(
        (bucket) => ({
          ...bucket,
          bucket_name: renamed(bucket.bucket_name, env),
        })
      ),
      vars: { ...(base.vars as Config), ENVIRONMENT: env },
    },
    own
  ) as Config;
  // Sorted, so the variables read in one order whichever file set them.
  const vars = Object.entries(config.vars as Config).toSorted(([a], [b]) =>
    a.localeCompare(b)
  );
  return { ...config, vars: Object.fromEntries(vars) };
};

/**
 * The IMAP bridge beside `worker`: named `<worker>-imap-bridge`, bound to it, on its account, then
 * the overlay's `bridge` object (its routes).
 */
export const renderBridgeConfig = (
  base: Config,
  worker: Config,
  overlay: Config,
  main: string
): Config => {
  const { $schema: _schema, ...local } = base;
  return merge(
    {
      ...local,
      ...(worker.account_id === undefined
        ? {}
        : { account_id: worker.account_id }),
      main,
      name: `${String(worker.name)}-imap-bridge`,
      services: (base.services as Config[]).map((service) => ({
        ...service,
        service: worker.name,
      })),
    },
    isRecord(overlay.bridge) ? overlay.bridge : {}
  ) as Config;
};

/**
 * What the button deploys: environment `production` under the Worker name `cubby`, with no account,
 * route or location hint of anyone's. The empty `DIRECTORY_LOCATION_HINT` is there so the button's
 * form asks for it.
 */
const BUTTON_ENVIRONMENT = "production";
const BUTTON_OVERLAY: Config = { vars: { DIRECTORY_LOCATION_HINT: "" } };

const generated = (source: string, command: string, config: Config) =>
  `// Generated from ${source} by \`${command}\`; edit the source, not this file.\n${JSON.stringify(config, null, 2)}\n`;

const workerDir = (root: string) => path.join(root, "packages/worker");

const readConfig = async (file: string): Promise<Config> =>
  parseJsonc(await readFile(file, "utf-8")) as Config;

const readBase = async (root: string, file: string) => {
  const config = await readConfig(path.join(workerDir(root), file));
  return {
    config,
    main: path.join(workerDir(root), String(config.main)),
  };
};

/** The button's config, as the repository root's `wrangler.jsonc` holds it. */
export const renderButtonConfig = async (root: string): Promise<Config> => {
  const base = await readBase(root, "wrangler.jsonc");
  return renderWorkerConfig(
    base.config,
    BUTTON_ENVIRONMENT,
    BUTTON_OVERLAY,
    path.relative(root, base.main)
  );
};

const BUTTON_CONFIG_COMMAND = "bun run wrangler:config";

export const writeButtonConfig = async (root: string): Promise<string> => {
  const file = path.join(root, "wrangler.jsonc");
  await writeFile(
    file,
    generated(
      "packages/worker/wrangler.jsonc",
      BUTTON_CONFIG_COMMAND,
      await renderButtonConfig(root)
    )
  );
  return file;
};

/** Where an Operator's private overlays and the configs rendered from them live (gitignored). */
const environmentsDir = (root: string) =>
  path.join(workerDir(root), "environments");

/**
 * Renders `<env>.wrangler.jsonc` and `<env>.bridge.wrangler.jsonc` from the overlay
 * `<env>.jsonc` beside them, for `wrangler -c`. Fails when the overlay is missing.
 */
export const writeEnvironmentConfigs = async (
  root: string,
  env: string
): Promise<{ bridge: string; worker: string }> => {
  const dir = environmentsDir(root);
  const overlayFile = path.join(dir, `${env}.jsonc`);
  const overlay = await readConfig(overlayFile);
  const base = await readBase(root, "wrangler.jsonc");
  const bridgeBase = await readBase(root, "wrangler.bridge.jsonc");
  const worker = renderWorkerConfig(
    base.config,
    env,
    overlay,
    path.relative(dir, base.main)
  );
  const bridge = renderBridgeConfig(
    bridgeBase.config,
    worker,
    overlay,
    path.relative(dir, bridgeBase.main)
  );
  const command = `bun run wrangler:config --env ${env}`;
  const files = {
    bridge: path.join(dir, `${env}.bridge.wrangler.jsonc`),
    worker: path.join(dir, `${env}.wrangler.jsonc`),
  };
  await mkdir(dir, { recursive: true });
  await writeFile(
    files.worker,
    generated(`../wrangler.jsonc and ${env}.jsonc`, command, worker)
  );
  await writeFile(
    files.bridge,
    generated(`../wrangler.bridge.jsonc and ${env}.jsonc`, command, bridge)
  );
  return files;
};
