import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  parseJsonc,
  renderBridgeConfig,
  renderButtonConfig,
  renderWorkerConfig,
} from "../src/wrangler-config";

const root = path.resolve(import.meta.dirname, "../../..");
const read = async (file: string) =>
  parseJsonc(await readFile(path.join(root, file), "utf-8")) as Record<
    string,
    unknown
  >;

const overlay = parseJsonc(`// An Operator's environment
{
  "name": "cubby-home",
  "account_id": "0123", /* pinned */
  "vars": { "DIRECTORY_LOCATION_HINT": "weur" },
  "routes": [{ "pattern": "mail.example.com", "custom_domain": true }],
  "r2_buckets": [{ "binding": "MAIL_REPLICA", "bucket_name": "cubby-home-eeur" },],
  "unsafe": { "bindings": [{ "name": "AUTH_LIMIT", "namespace_id": "2001" }] },
  "bridge": { "routes": [{ "pattern": "https://bridge.example.com//x", "custom_domain": true }] },
}`) as Record<string, unknown>;

describe("wrangler configs", () => {
  it("keeps the committed root config, the button's, rendered from the local one", async () => {
    expect(await read("wrangler.jsonc")).toEqual(
      await renderButtonConfig(root)
    );
  });

  it("renames resources by convention and merges an overlay by binding name", async () => {
    const base = await read("packages/worker/wrangler.jsonc");
    const worker = renderWorkerConfig(base, "home", overlay, "src/index.ts");
    expect(worker).toMatchObject({
      account_id: "0123",
      analytics_engine_datasets: [
        { binding: "METRICS", dataset: "cubby_home" },
      ],
      name: "cubby-home",
      r2_buckets: [
        { binding: "MAIL", bucket_name: "cubby-home" },
        { binding: "MAIL_REPLICA", bucket_name: "cubby-home-eeur" },
      ],
      routes: [{ custom_domain: true, pattern: "mail.example.com" }],
      vars: { DIRECTORY_LOCATION_HINT: "weur", ENVIRONMENT: "home" },
    });
    expect(JSON.stringify(worker)).not.toContain("cubby-dev");
    expect(worker).not.toHaveProperty("bridge");
    const limits = (worker.unsafe as { bindings: Record<string, unknown>[] })
      .bindings;
    expect(limits.map(({ name }) => name)).toEqual([
      "AUTH_LIMIT",
      "IMPORT_LIMIT",
      "IMAP_IP_LIMIT",
    ]);
    expect(limits[0]).toMatchObject({
      namespace_id: "2001",
      simple: { limit: 10, period: 60 },
    });

    const bridge = renderBridgeConfig(
      await read("packages/worker/wrangler.bridge.jsonc"),
      worker,
      overlay,
      "src/imap/bridge.ts"
    );
    expect(bridge).toMatchObject({
      account_id: "0123",
      name: "cubby-home-imap-bridge",
      routes: [{ pattern: "https://bridge.example.com//x" }],
      services: [{ binding: "IMAP", service: "cubby-home" }],
    });
  });
});
