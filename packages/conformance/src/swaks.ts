// swaks (https://www.jetmore.org/john/code/swaks/), the SMTP test tool the smtp suite drives. It is
// GPL-2.0-or-later, so it is never vendored or committed: the Operator's own `swaks` on PATH is used
// when present, else the released script is fetched once into the gitignored `.conformance/swaks/`
// and checked against its pinned SHA-256.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { CACHE_DIR } from "./paths";
import { log, SuiteUnavailableError } from "./suite";

export const SWAKS_VERSION = "20240103.0";
const SWAKS_URL = `https://www.jetmore.org/john/code/swaks/files/swaks-${SWAKS_VERSION}/swaks`;
/** The released script's SHA-256, measured 2026-10-25. */
const SWAKS_SHA256 =
  "246dba47e48b8a334505925751233c78c6faf5df50d126ef74230a3ffc4d3138";

const perlHasSsl = (): boolean =>
  Bun.which("perl") !== null &&
  Bun.spawnSync(["perl", "-MNet::SSLeay", "-e", "1"], {
    stderr: "ignore",
    stdout: "ignore",
  }).exitCode === 0;

/** Fetches the pinned release into `file`, refusing any other bytes. */
const fetchSwaks = async (file: string): Promise<void> => {
  const response = await fetch(SWAKS_URL);
  if (!response.ok) {
    throw new Error(`fetching ${SWAKS_URL}: HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== SWAKS_SHA256) {
    throw new Error(
      `${SWAKS_URL} has SHA-256 ${digest}, not the pinned ${SWAKS_SHA256}`
    );
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.part`, bytes);
  await rename(`${file}.part`, file);
};

/** The Operator's `swaks` on PATH, with a warning when it is another version; null when none. */
const installedSwaks = (): string[] | null => {
  const installed = Bun.which("swaks");
  if (installed === null) {
    return null;
  }
  const version = Bun.spawnSync([installed, "--version"]).stdout.toString();
  if (!version.includes(SWAKS_VERSION)) {
    log(
      `WARNING: ${installed} is not swaks ${SWAKS_VERSION}; differences may come from it.`
    );
  }
  return [installed];
};

/** The command that runs swaks: the Operator's, or the pinned release under Perl. */
export const swaksCommand = async (): Promise<string[]> => {
  const installed = installedSwaks();
  if (installed) {
    return installed;
  }
  if (!perlHasSsl()) {
    throw new SuiteUnavailableError(
      "swaks needs Perl with Net::SSLeay (the macOS system Perl has it), or swaks on PATH"
    );
  }
  const file = path.join(CACHE_DIR, "swaks", SWAKS_VERSION, "swaks");
  if (!existsSync(file)) {
    await fetchSwaks(file);
  }
  return ["perl", file];
};
