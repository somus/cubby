// Interop run through Bulwark Webmail (AGPL-3.0), a browser JMAP client: the Lite release (the same
// browser code as the full edition, without its Node.js server) served from its own HTTPS origin,
// driven in Playwright's headless Chromium (src/bulwark/browser.ts, src/bulwark/driver.mjs). The
// browser talks JMAP to the edge stand-in cross-origin, as on a real deployment: Session, API,
// upload, download and EventSource, all as fetches with Authorization. The checks are in
// src/bulwark/checks.ts.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { runChecks, setStage } from "../client-checks";
import type { ClientCheck } from "../client-checks";
import { log } from "../suite";
import type { Suite } from "../suite";
import { startBrowser } from "./browser";
import type { Browser } from "./browser";
import { bulwarkChecks } from "./checks";
import { BULWARK_VERSION, findBulwark } from "./install";
import type { BulwarkInstall } from "./install";
import { bulwarkPage } from "./page";
import { startStaticSite } from "./static";
import { parseWire } from "./wire";

let install: BulwarkInstall | undefined;

/** Finds the fetched release, playwright-core and Chromium (see src/bulwark/install.ts). */
const prepare: Suite["prepare"] = async () => {
  install = await findBulwark();
  log(`Using Bulwark Lite ${BULWARK_VERSION} from ${install.siteDir}`);
  return install.siteDir;
};

/** The config.json Lite reads at start: our edge stand-in as its only server, token login shown. */
const liteConfig = (jmapServerUrl: string) =>
  JSON.stringify({
    allowCustomJmapEndpoint: false,
    appName: "Bulwark",
    jmapServerUrl,
    loginShowTokenLogin: true,
    rememberMeEnabled: false,
  });

/** The admin policy: the gates for Bulwark's virtual All mail, All unread and Starred views. */
const LITE_POLICY = JSON.stringify({
  features: {
    crossAllViewEnabled: true,
    crossStarredViewEnabled: true,
    crossUnreadViewEnabled: true,
  },
});

/** The check, with a screenshot of the page when it fails. */
const withScreenshot =
  (browser: Browser, home: string) =>
  (check: ClientCheck): ClientCheck => ({
    ...check,
    run: async () => {
      try {
        await check.run();
      } catch (error) {
        await browser
          .call("screenshot", {
            path: path.join(home, `failed-${check.id}.png`),
          })
          .catch(() => null);
        throw error;
      }
    },
  });

const run: Suite["run"] = async (context) => {
  if (!install) {
    throw new Error("the Bulwark suite was not prepared");
  }
  const { server, tls } = context;
  const stage = await setStage(context, "bulwark");
  const wirePath = path.join(stage.home, "wire.jsonl");
  const site = startStaticSite(
    install.siteDir,
    { "config.json": liteConfig(server.origin), "policy.json": LITE_POLICY },
    tls
  );
  context.track(site.stop);
  log(`${stage.label} Bulwark Lite at ${site.origin}`);
  const browser = await startBrowser({
    browsersDir: install.browsersDir,
    home: stage.home,
    jmapOrigin: server.origin,
    modulesDir: install.modulesDir,
    tls,
    wirePath,
  });
  context.track(browser.stop);
  const checks = bulwarkChecks({
    context,
    page: bulwarkPage(browser),
    siteOrigin: site.origin,
    stage,
    wire: async () =>
      parseWire(await readFile(wirePath, "utf-8").catch(() => "")),
  });
  const glob =
    context.filter === undefined ? undefined : new Bun.Glob(context.filter);
  try {
    return await runChecks(
      stage.label,
      checks.map(withScreenshot(browser, stage.home)),
      glob && ((id) => glob.match(id))
    );
  } finally {
    const finalPage = path.join(stage.home, "final.png");
    await browser.call("screenshot", { path: finalPage }).catch(() => null);
    await browser.stop();
    await site.stop();
    log(`${stage.label} wire log ${wirePath}, final page ${finalPage}`);
  }
};

export const bulwark: Suite = {
  name: "bulwark",
  needsEdge: true,
  needsRelay: false,
  prepare,
  run,
  stagingUnsupported:
    "its messages are delivered through wrangler dev's /cdn-cgi/local/email and its send check reads what Miniflare's send_email stub wrote; a deployed Worker has neither",
  tablePath: path.resolve(import.meta.dir, "../../expected/bulwark.json"),
};
