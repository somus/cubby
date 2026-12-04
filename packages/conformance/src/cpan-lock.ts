/** A path under a CPAN mirror's `authors/id/`, e.g. `R/RJ/RJBS/Test-Routine-0.032.tar.gz`. */
export const CPAN_PATH = /^[A-Z]\/[A-Z]{2}\/[A-Z][A-Z0-9-]*\/[\w.+-]+$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

/** One locked CPAN distribution. */
export interface LockedDist {
  /** The distribution's path under `authors/id/`. */
  pathname: string;
  sha256: string;
}

/**
 * The distributions in `perl/cpan.lock`, in install order: one `<CPAN path> <SHA-256>` line each,
 * `#` comments and blank lines skipped. Anything else is refused.
 */
export const parseLock = (text: string): LockedDist[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [pathname = "", hash = "", ...rest] = line.split(/\s+/u);
      if (!CPAN_PATH.test(pathname) || !SHA256.test(hash) || rest.length > 0) {
        throw new Error(
          `perl/cpan.lock: expected "<CPAN path> <SHA-256>", got "${line}"`
        );
      }
      return { pathname, sha256: hash };
    });
