// Environments for child processes, built from an allowlist instead of the harness's own
// environment, so credentials the Operator has exported (CLOUDFLARE_API_TOKEN, cloud keys, registry
// tokens) never reach wrangler, the suites, Perl or the interop binary.

/** What every child may inherit: where programs and the home directory are, locale, terminal. */
const BASE = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TERM",
  "TZ",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
];

const PROXIES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

/** What build and download steps (git, npm, cargo) may also inherit. */
const TOOLS = [
  ...PROXIES,
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
];

const pick = (keys: string[]): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
};

const withExtra = (
  env: Record<string, string>,
  extra: Record<string, string | undefined>
): Record<string, string> => {
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
};

/**
 * The environment for a process under test or serving the test (wrangler, the jmapio suite, a
 * Fastmail test file, the interop binary): the base allowlist plus what the harness sets.
 */
export const runEnv = (
  extra: Record<string, string | undefined> = {}
): Record<string, string> => withExtra(pick(BASE), extra);

/** The environment for a build or download step: the base allowlist, proxies, CA and toolchains. */
export const toolEnv = (
  extra: Record<string, string | undefined> = {}
): Record<string, string> => withExtra(pick([...BASE, ...TOOLS]), extra);

/** Only the proxy settings, for downloads made by a process with an environment of its own (cpanm). */
export const proxyEnv = (): Record<string, string> => pick(PROXIES);
