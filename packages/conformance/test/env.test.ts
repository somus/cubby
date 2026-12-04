import { afterEach, describe, expect, test } from "vitest";

import { proxyEnv, runEnv, toolEnv } from "../src/env";

const SET = {
  AWS_SECRET_ACCESS_KEY: "secret",
  CLOUDFLARE_API_TOKEN: "token",
  HOME: "/home/operator",
  HTTPS_PROXY: "http://proxy.test:3128",
  NPM_TOKEN: "npm",
  PATH: "/usr/bin:/bin",
  RUSTUP_HOME: "/opt/rustup",
};
const saved = Object.fromEntries(
  Object.keys(SET).map((key) => [key, process.env[key]])
);

const restore = () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
};

describe("child environments", () => {
  afterEach(restore);

  test("a process under test gets the allowlist and what the harness sets", () => {
    Object.assign(process.env, SET);
    const env = runEnv({ CUBBY_X: "1", PATH: undefined });
    expect(env.HOME).toBe("/home/operator");
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.CUBBY_X).toBe("1");
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
  });

  test("build steps also get proxies and toolchain homes, still no credentials", () => {
    Object.assign(process.env, SET);
    const env = toolEnv();
    expect(env.HTTPS_PROXY).toBe("http://proxy.test:3128");
    expect(env.RUSTUP_HOME).toBe("/opt/rustup");
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(proxyEnv().HTTPS_PROXY).toBe("http://proxy.test:3128");
    expect(proxyEnv().HOME).toBeUndefined();
  });
});
