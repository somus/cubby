// What the Bulwark run needs on this machine, all under the gitignored `.conformance/bulwark/`:
// the Bulwark Lite release zip, checked against its pinned SHA-256 and unzipped; playwright-core,
// installed with `npm ci` from our lockfile; and Playwright's headless Chromium. Bulwark is
// AGPL-3.0 and is only run here, never vendored or committed. `bun run conformance --fetch-bulwark`
// downloads them; a run only checks that they are there (and the zip's hash), so a machine without
// them skips the suite under `--suite all` the way a missing aerc or meli does.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { toolEnv } from "../env";
import { CACHE_DIR } from "../paths";
import { log, must, SuiteUnavailableError } from "../suite";

/** The Bulwark release the table was made with; `commit` in the table is its tag's commit. */
export const BULWARK_VERSION = "1.17.1";

const ZIP_NAME = `bulwark-lite-${BULWARK_VERSION}.zip`;
const ZIP_URL = `https://github.com/bulwarkmail/webmail/releases/download/${BULWARK_VERSION}/${ZIP_NAME}`;
/**
 * SHA-256 of `bulwark-lite-1.17.1.zip`. It is the hash in the release's own
 * `bulwark-lite-1.17.1.zip.sha256` asset and the digest GitHub records for the asset
 * (`gh release view 1.17.1 --repo bulwarkmail/webmail --json assets`), and the file passes
 * `gh attestation verify --repo bulwarkmail/webmail` (build provenance, from 1.12.0 on; for
 * 1.17.1 signed by `static-lite.yml` at the tag's commit, checked 2026-10-23).
 */
const ZIP_SHA256 =
  "b32d2a6c01e41617aac90061a440977be73a26e0e69ee89eac5b8b25c17553e0";

const ROOT = path.join(CACHE_DIR, "bulwark");
const ZIP_PATH = path.join(ROOT, ZIP_NAME);
const MARKER = ".cubby-sha256";
/** The driver's npm dependencies (playwright-core), pinned with integrity hashes. */
const DRIVER_PACKAGE = path.resolve(import.meta.dir, "../../bulwark");

/** Where everything the run uses lives once fetched. */
export interface BulwarkInstall {
  /** The unzipped release, served as is. */
  siteDir: string;
  /** Where playwright-core is installed (`node_modules`' parent). */
  modulesDir: string;
  /** PLAYWRIGHT_BROWSERS_PATH. */
  browsersDir: string;
}

const INSTALL: BulwarkInstall = {
  browsersDir: path.join(ROOT, "browsers"),
  modulesDir: path.join(ROOT, "driver"),
  siteDir: path.join(ROOT, BULWARK_VERSION),
};

const sha256 = async (file: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

/** Whether both files exist and hold the same text. */
const sameFile = async (a: string, b: string): Promise<boolean> => {
  const [first, second] = await Promise.all([
    readFile(a, "utf-8").catch(() => null),
    readFile(b, "utf-8").catch(() => null),
  ]);
  return first !== null && first === second;
};

/** The path of the Chromium playwright-core installed (its headless shell beside it), asked from Playwright. */
const chromiumPath = (): Promise<string> =>
  must(
    [
      "node",
      "-e",
      `const { chromium } = require(${JSON.stringify(path.join(INSTALL.modulesDir, "node_modules", "playwright-core"))}); process.stdout.write(chromium.executablePath());`,
    ],
    INSTALL.modulesDir,
    toolEnv({ PLAYWRIGHT_BROWSERS_PATH: INSTALL.browsersDir })
  );

/** Why Node.js cannot run the driver, if it cannot. */
const nodeProblem = () =>
  Promise.resolve(
    Bun.which("node")
      ? undefined
      : "Node.js is not on PATH; the browser driver runs under Node"
  );

/** Whether the release zip is there; throws when it is there but not the pinned file. */
const zipProblem = async (): Promise<string | undefined> => {
  if (!existsSync(ZIP_PATH)) {
    return `Bulwark Lite ${BULWARK_VERSION} is not in ${ROOT}`;
  }
  const hash = await sha256(ZIP_PATH);
  if (hash !== ZIP_SHA256) {
    // Not a skip: a file that is there and wrong must never be served.
    throw new Error(
      `${ZIP_PATH} has SHA-256 ${hash}, not the pinned ${ZIP_SHA256}; delete it and fetch again`
    );
  }
  return undefined;
};

const unzipProblem = async (): Promise<string | undefined> => {
  const unzipped = await readFile(
    path.join(INSTALL.siteDir, MARKER),
    "utf-8"
  ).catch(() => "");
  return unzipped.trim() === ZIP_SHA256
    ? undefined
    : `Bulwark Lite ${BULWARK_VERSION} is not unzipped in ${INSTALL.siteDir}`;
};

const driverProblem = async (): Promise<string | undefined> => {
  const locked = await sameFile(
    path.join(DRIVER_PACKAGE, "package-lock.json"),
    path.join(INSTALL.modulesDir, "package-lock.json")
  );
  const installed = existsSync(
    path.join(INSTALL.modulesDir, "node_modules", "playwright-core")
  );
  return locked && installed
    ? undefined
    : `playwright-core is not installed in ${INSTALL.modulesDir} from packages/conformance/bulwark/package-lock.json`;
};

const chromiumProblem = async (): Promise<string | undefined> => {
  const chromium = await chromiumPath().catch(() => "");
  return chromium && existsSync(chromium)
    ? undefined
    : `Playwright's Chromium is not installed in ${INSTALL.browsersDir}`;
};

/** What is missing or wrong in the install, if anything: the first problem, in this order. */
const problem = async (): Promise<string | undefined> => {
  for (const check of [
    nodeProblem,
    zipProblem,
    unzipProblem,
    driverProblem,
    chromiumProblem,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- each step assumes the ones before it
    const found = await check();
    if (found) {
      return found;
    }
  }
  return undefined;
};

/**
 * The install, when everything is there. Throws SuiteUnavailableError naming what is missing and
 * how to fetch it.
 */
export const findBulwark = async (): Promise<BulwarkInstall> => {
  const missing = await problem();
  if (missing) {
    throw new SuiteUnavailableError(
      `${missing}; run \`bun run conformance --fetch-bulwark\` to download Bulwark Lite ${BULWARK_VERSION}, playwright-core and Chromium into .conformance/bulwark/`
    );
  }
  return INSTALL;
};

/** Downloads the release zip (when missing) and checks it against the pinned hash. */
const fetchZip = async (): Promise<void> => {
  if (!existsSync(ZIP_PATH)) {
    log(`Downloading ${ZIP_URL}...`);
    const response = await fetch(ZIP_URL);
    if (!response.ok) {
      throw new Error(`${ZIP_URL}: HTTP ${response.status}`);
    }
    const partial = `${ZIP_PATH}.partial`;
    await Bun.write(partial, response);
    await rename(partial, ZIP_PATH);
  }
  const hash = await sha256(ZIP_PATH);
  if (hash !== ZIP_SHA256) {
    await rm(ZIP_PATH, { force: true });
    throw new Error(
      `${ZIP_NAME} has SHA-256 ${hash}, not the pinned ${ZIP_SHA256}; it was deleted`
    );
  }
};

/** Unzips the checked zip into a fresh directory, then moves it into place. */
const unzip = async (): Promise<void> => {
  const marker = path.join(INSTALL.siteDir, MARKER);
  const unzipped = await readFile(marker, "utf-8").catch(() => "");
  if (unzipped.trim() === ZIP_SHA256) {
    return;
  }
  const staging = `${INSTALL.siteDir}.partial`;
  await rm(staging, { force: true, recursive: true });
  await rm(INSTALL.siteDir, { force: true, recursive: true });
  await mkdir(staging, { recursive: true });
  await must(["unzip", "-q", ZIP_PATH, "-d", staging], ROOT);
  await writeFile(path.join(staging, MARKER), `${ZIP_SHA256}\n`);
  await rename(staging, INSTALL.siteDir);
};

/** Installs playwright-core from our lockfile, then Playwright's headless Chromium. */
const installDriver = async (): Promise<void> => {
  await mkdir(INSTALL.modulesDir, { recursive: true });
  await Promise.all(
    ["package.json", "package-lock.json"].map((file) =>
      copyFile(
        path.join(DRIVER_PACKAGE, file),
        path.join(INSTALL.modulesDir, file)
      )
    )
  );
  await must(
    ["npm", "ci", "--no-audit", "--no-fund", "--ignore-scripts"],
    INSTALL.modulesDir
  );
  await must(
    [
      "node",
      path.join(
        INSTALL.modulesDir,
        "node_modules",
        "playwright-core",
        "cli.js"
      ),
      "install",
      "chromium",
    ],
    INSTALL.modulesDir,
    toolEnv({ PLAYWRIGHT_BROWSERS_PATH: INSTALL.browsersDir })
  );
};

/** `--fetch-bulwark`: downloads and checks everything the Bulwark run needs. */
export const fetchBulwark = async (): Promise<void> => {
  await mkdir(ROOT, { recursive: true });
  await fetchZip();
  await unzip();
  await installDriver();
  await findBulwark();
  log(
    `Bulwark Lite ${BULWARK_VERSION}, playwright-core and Chromium are in ${ROOT}.`
  );
};
