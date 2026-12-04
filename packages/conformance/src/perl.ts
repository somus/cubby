// The Perl toolchain for fastmail/JMAP-TestSuite, kept entirely inside the gitignored cache: a
// pinned, checksummed cpanm in `.conformance/bin/`, and the CPAN distributions named in
// `perl/cpan.lock` installed into `.conformance/perl5` with the Perl on PATH (the system Perl on
// macOS). The harness downloads each distribution over HTTPS and checks its SHA-256 against the
// lock before cpanm sees it; cpanm then installs only from that local copy and never goes to the
// network. Nothing is written to `~/.cpanm`, `~/perl5` or system directories: cpanm runs with HOME,
// PERL_CPANM_HOME and TMPDIR inside the cache and with any local::lib or MakeMaker settings from
// the caller's environment removed.
/* oxlint-disable no-await-in-loop -- downloads run in a few lanes, each one file at a time */
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { CPAN_PATH, parseLock } from "./cpan-lock";
import type { LockedDist } from "./cpan-lock";
import { proxyEnv } from "./env";
import { CACHE_DIR } from "./paths";
import { log, must } from "./suite";

/** cpanminus 1.7049, the fatpacked script from its release tag (what https://cpanmin.us serves). */
const CPANM = {
  sha256: "137e8c5856e09867f6d7631d6d67a5e7778166962e29830c573cbbbab6ed2e21",
  url: "https://raw.githubusercontent.com/miyagawa/cpanminus/1.7049/cpanm",
};

/** Where `--lock-perl` resolves the cpanfile; every download is HTTPS, and the HTTP metadb is off. */
const CPAN_MIRROR = "https://www.cpan.org";

/** Where locked distributions are downloaded from: CPAN, then BackPAN for ones since deleted. */
const DIST_SOURCES = [
  `${CPAN_MIRROR}/authors/id/`,
  "https://backpan.perl.org/authors/id/",
];

const DOWNLOAD_LANES = 8;

/** The committed lock: one `<CPAN path> <SHA-256>` line per distribution, in install order. */
const LOCK_PATH = path.resolve(import.meta.dir, "../perl/cpan.lock");
const CPANM_PATH = path.join(CACHE_DIR, "bin", "cpanm");
export const PERL_LIB = path.join(CACHE_DIR, "perl5");
const CPANM_HOME = path.join(CACHE_DIR, "cpanm-home");
/** The verified distributions, laid out as a CPAN mirror (`authors/id/...`) with no index. */
const DIST_MIRROR = path.join(CACHE_DIR, "cpan-dists");
const DEPS_MARKER = path.join(PERL_LIB, ".cubby-deps");
const INSTALL_LOG = path.join(CACHE_DIR, "cpanm-install.log");
/** `--lock-perl` works in its own library and cpanm home, so the installed one stays usable. */
const LOCK_LIB = path.join(CACHE_DIR, "perl5-lock");
const LOCK_HOME = path.join(CACHE_DIR, "cpanm-lock-home");
const LOCK_LOG = path.join(CACHE_DIR, "cpanm-lock.log");

/** Modules the run needs beyond the cpanfile; the system Perl usually provides them. */
const RUNTIME_MODULES = ["LWP::Protocol::https", "IO::Socket::SSL"];

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

/** The Perl on PATH; the dependencies are built against it. */
export const perlBinary = (): string => {
  const perl = Bun.which("perl");
  if (!perl) {
    throw new Error(
      "perl was not found on PATH; the Fastmail suite needs Perl 5.14 or later (macOS ships one in /usr/bin)."
    );
  }
  return perl;
};

/**
 * An environment for Perl processes that cannot reach outside the cache: no inherited
 * PERL5LIB, local::lib or MakeMaker/Module::Build options, and HOME and TMPDIR in the cache.
 */
export const perlEnv = (
  extra: Record<string, string> = {}
): Record<string, string> => ({
  HOME: CPANM_HOME,
  LANG: "C",
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  PERL_CPANM_HOME: CPANM_HOME,
  TMPDIR: CPANM_HOME,
  ...extra,
});

/** Downloads cpanm over HTTPS on first use and refuses it unless its SHA-256 matches the pin. */
const ensureCpanm = async (): Promise<void> => {
  if (existsSync(CPANM_PATH)) {
    const present = sha256(await readFile(CPANM_PATH));
    if (present === CPANM.sha256) {
      return;
    }
    log(`${CPANM_PATH} does not match the pinned SHA-256; downloading again.`);
  }
  log(`Downloading cpanm from ${CPANM.url}...`);
  const response = await fetch(CPANM.url);
  if (!response.ok) {
    throw new Error(`Downloading cpanm: HTTP ${response.status}`);
  }
  const body = new Uint8Array(await response.arrayBuffer());
  const actual = sha256(body);
  if (actual !== CPANM.sha256) {
    throw new Error(
      `cpanm from ${CPANM.url} has SHA-256 ${actual}, expected ${CPANM.sha256}; refusing to run it.`
    );
  }
  await mkdir(path.dirname(CPANM_PATH), { recursive: true });
  const partial = `${CPANM_PATH}.partial`;
  await writeFile(partial, body);
  await chmod(partial, 0o755);
  await rename(partial, CPANM_PATH);
};

/**
 * Puts one locked distribution into the local mirror: kept when the copy there matches, else
 * downloaded over HTTPS. A download whose SHA-256 differs from the lock is refused outright.
 */
const fetchDist = async (dist: LockedDist): Promise<void> => {
  const file = path.join(DIST_MIRROR, "authors", "id", dist.pathname);
  if (existsSync(file) && sha256(await readFile(file)) === dist.sha256) {
    return;
  }
  for (const source of DIST_SOURCES) {
    const url = `${source}${dist.pathname}`;
    const response = await fetch(url);
    if (response.status === 404) {
      continue;
    }
    if (!response.ok) {
      throw new Error(`Downloading ${url}: HTTP ${response.status}`);
    }
    const body = new Uint8Array(await response.arrayBuffer());
    const actual = sha256(body);
    if (actual !== dist.sha256) {
      throw new Error(
        `${url} has SHA-256 ${actual}, but ${LOCK_PATH} pins ${dist.sha256}; refusing to install it.`
      );
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.partial`, body);
    await rename(`${file}.partial`, file);
    return;
  }
  throw new Error(`${dist.pathname} is on neither CPAN nor BackPAN`);
};

const fetchLocked = async (lock: LockedDist[]): Promise<void> => {
  const queue = [...lock];
  const lane = async () => {
    for (let dist = queue.shift(); dist !== undefined; dist = queue.shift()) {
      await fetchDist(dist);
    }
  };
  await Promise.all(Array.from({ length: DOWNLOAD_LANES }, lane));
};

/** Runs cpanm with the given Perl and environment, its output going to `logPath`. */
const cpanm = async (
  perl: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; logPath: string }
): Promise<void> => {
  const output = openSync(options.logPath, "a");
  const child = Bun.spawn([perl, CPANM_PATH, ...args], {
    cwd: options.cwd,
    env: options.env,
    stderr: output,
    stdin: "ignore",
    stdout: output,
  });
  const code = await child.exited;
  closeSync(output);
  if (code !== 0) {
    throw new Error(
      `cpanm failed with ${code}; see ${options.logPath} and ${options.env.PERL_CPANM_HOME}/build.log`
    );
  }
};

/**
 * Installs the locked distributions into `.conformance/perl5`, from scratch, when the lock, the
 * cpanfile, the Perl or cpanm changed since the last install. Each distribution is downloaded and
 * checked against its SHA-256 first; cpanm then installs them in the lock's order from that local
 * copy alone (`--mirror file://... --mirror-only`, a mirror with no index), so a dependency the
 * lock lacks fails the install instead of being fetched. A last `--installdeps .` confirms the
 * suite's cpanfile is satisfied. Tests of the dependencies are skipped (`--notest`).
 */
export const ensurePerlDependencies = async (
  suiteDir: string
): Promise<void> => {
  const perl = perlBinary();
  const perlVersion = await must(
    [perl, "-MConfig", "-e", "print qq{$^V $Config{archname}}"],
    suiteDir,
    perlEnv()
  );
  const cpanfile = await readFile(path.join(suiteDir, "cpanfile"), "utf-8");
  const lockText = await readFile(LOCK_PATH, "utf-8");
  const lock = parseLock(lockText);
  const wanted = sha256(
    [perl, perlVersion, CPANM.sha256, sha256(cpanfile), sha256(lockText)].join(
      "\n"
    )
  );
  const installed = await readFile(DEPS_MARKER, "utf-8").catch(() => "");
  if (installed.trim() !== wanted) {
    await ensureCpanm();
    log(
      `Downloading the ${lock.length} distributions in ${LOCK_PATH} into ${DIST_MIRROR}...`
    );
    await fetchLocked(lock);
    await rm(PERL_LIB, { force: true, recursive: true });
    await mkdir(CPANM_HOME, { recursive: true });
    await writeFile(INSTALL_LOG, "");
    log(
      `Installing them into ${PERL_LIB} (a few minutes the first time; log: ${INSTALL_LOG})...`
    );
    const common = [
      "--mirror",
      `file://${DIST_MIRROR}`,
      "--mirror-only",
      "--notest",
      "--quiet",
      "--no-man-pages",
      "--local-lib-contained",
      PERL_LIB,
    ];
    const options = { cwd: suiteDir, env: perlEnv(), logPath: INSTALL_LOG };
    await cpanm(
      perl,
      [...common, ...lock.map(({ pathname }) => pathname)],
      options
    );
    await cpanm(perl, [...common, "--installdeps", "."], options);
    await writeFile(DEPS_MARKER, `${wanted}\n`);
  }
  for (const module of RUNTIME_MODULES) {
    const loads = Bun.spawnSync(
      [perl, `-I${path.join(PERL_LIB, "lib/perl5")}`, `-M${module}`, "-e1"],
      { env: perlEnv(), stderr: "ignore", stdout: "ignore" }
    );
    if (loads.exitCode !== 0) {
      throw new Error(
        `The Perl module ${module} is missing; it needs OpenSSL headers to build. Install it into ${PERL_LIB} with ${CPANM_PATH}, or use a Perl that provides it.`
      );
    }
  }
};

/** The CPAN path cpanm recorded for an installed distribution (`.meta/<dist>/install.json`). */
const installedPathname = async (dist: string): Promise<string> => {
  const records = new Bun.Glob(`lib/perl5/*/.meta/${dist}/install.json`);
  for await (const file of records.scan({ cwd: LOCK_LIB, dot: true })) {
    const meta = JSON.parse(
      await readFile(path.join(LOCK_LIB, file), "utf-8")
    ) as { pathname?: unknown };
    if (typeof meta.pathname === "string" && CPAN_PATH.test(meta.pathname)) {
      return meta.pathname;
    }
  }
  throw new Error(`${LOCK_LIB} has no install record for ${dist}`);
};

/**
 * Rewrites `perl/cpan.lock` (`bun run conformance --lock-perl`): resolves the suite's cpanfile
 * from scratch against CPAN over HTTPS only (`--mirror https://www.cpan.org --mirror-only`, so
 * cpanm's HTTP metadb is never asked) into a scratch library, then records each distribution
 * cpanm installed, in its install order, with the SHA-256 of the file it downloaded.
 */
export const lockPerlDependencies = async (suiteDir: string): Promise<void> => {
  const perl = perlBinary();
  if (!Bun.which("curl")) {
    throw new Error(
      "--lock-perl downloads through curl, which verifies TLS against the system's CAs; curl was not found on PATH."
    );
  }
  await ensureCpanm();
  await rm(LOCK_LIB, { force: true, recursive: true });
  await rm(LOCK_HOME, { force: true, recursive: true });
  await mkdir(LOCK_HOME, { recursive: true });
  await writeFile(LOCK_LOG, "");
  log(
    `Resolving the Fastmail suite's cpanfile from ${CPAN_MIRROR} into ${LOCK_LIB} (log: ${LOCK_LOG})...`
  );
  await cpanm(
    perl,
    [
      "--mirror",
      CPAN_MIRROR,
      "--mirror-only",
      // cpanm would try LWP first, which on the macOS system Perl has no CA bundle and cannot
      // fetch over HTTPS; curl verifies against the system's CAs.
      "--no-lwp",
      "--no-wget",
      "--notest",
      "--no-man-pages",
      "--local-lib-contained",
      LOCK_LIB,
      "--installdeps",
      ".",
    ],
    {
      cwd: suiteDir,
      env: perlEnv({
        ...proxyEnv(),
        HOME: LOCK_HOME,
        PERL_CPANM_HOME: LOCK_HOME,
        TMPDIR: LOCK_HOME,
      }),
      logPath: LOCK_LOG,
    }
  );
  const buildDir = path.join(LOCK_HOME, "latest-build");
  const buildLog = await readFile(path.join(buildDir, "build.log"), "utf-8");
  const dists = [
    ...buildLog.matchAll(/^Successfully installed (?<dist>\S+)/gmu),
  ].map((match) => match.groups?.dist as string);
  const lines: string[] = [];
  for (const dist of dists) {
    const pathname = await installedPathname(dist);
    const tarball = path.join(buildDir, path.basename(pathname));
    lines.push(`${pathname} ${sha256(await readFile(tarball))}`);
  }
  const perlVersion = await must(
    [perl, "-MConfig", "-e", "print qq{$^V $Config{archname}}"],
    suiteDir,
    perlEnv()
  );
  await writeFile(
    LOCK_PATH,
    [
      "# CPAN distributions for fastmail/JMAP-TestSuite's cpanfile, in install order: the path under",
      "# authors/id/ and the SHA-256 of the file. Written by `bun run conformance --lock-perl`",
      `# against ${perlVersion}; modules that Perl provides are not listed.`,
      ...lines,
      "",
    ].join("\n")
  );
  log(`Wrote ${dists.length} distributions to ${LOCK_PATH}.`);
};
