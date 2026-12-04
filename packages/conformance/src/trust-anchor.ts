// macOS clients built with Go (aerc) verify TLS only through Security.framework, which ignores
// SSL_CERT_FILE and trusts only the keychain. Rather than add the harness CA to a keychain, the
// harness builds `interop/macos-trust/trust-anchor.c` into a small library and preloads it into
// the client with DYLD_INSERT_LIBRARIES: it pins every trust evaluation in that one process to the
// harness CA alone. Elsewhere the client reads SSL_CERT_FILE and no library is needed.
// This works only because Homebrew's aerc is not built with the hardened runtime: dyld ignores
// DYLD_INSERT_LIBRARIES for a hardened binary, so such a build would fail TLS against the harness CA.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { toolEnv } from "./env";
import { CACHE_DIR } from "./paths";
import { must } from "./suite";
import type { TlsFiles } from "./tls";

const SOURCE = path.resolve(
  import.meta.dir,
  "../interop/macos-trust/trust-anchor.c"
);

/**
 * Builds the library into `.conformance/bin` for this machine's architecture when its source
 * changed; returns its path. dyld refuses to insert a library of another architecture.
 */
export const buildTrustAnchor = async (): Promise<string> => {
  const source = await readFile(SOURCE);
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const binDir = path.join(CACHE_DIR, "bin");
  const library = path.join(binDir, `trust-anchor-${arch}-${hash}.dylib`);
  if (!existsSync(library)) {
    await mkdir(binDir, { recursive: true });
    await must(
      [
        "cc",
        "-arch",
        arch,
        "-dynamiclib",
        "-O2",
        "-Wall",
        "-Werror",
        "-o",
        library,
        SOURCE,
        "-framework",
        "Security",
        "-framework",
        "CoreFoundation",
      ],
      binDir,
      toolEnv()
    );
  }
  return library;
};

/**
 * The environment that makes a client trust the harness CA and nothing else: on macOS the
 * preloaded library (given `library`) and the CA as DER, written next to the PEM; elsewhere
 * `SSL_CERT_FILE`.
 */
export const trustEnv = async (
  tls: TlsFiles,
  library: string | undefined
): Promise<Record<string, string>> => {
  if (library === undefined) {
    return { SSL_CERT_FILE: tls.caPath };
  }
  const der = tls.caPath.replace(/\.pem$/u, ".der");
  await must(
    ["openssl", "x509", "-in", tls.caPath, "-outform", "der", "-out", der],
    path.dirname(der),
    toolEnv()
  );
  return {
    CUBBY_TRUST_ANCHOR_DER: der,
    DYLD_INSERT_LIBRARIES: library,
  };
};
