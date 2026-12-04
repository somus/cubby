// A static web server for Bulwark Lite, the way its README asks a host to serve it: every file
// from the unzipped release, the shipped security headers, deep links below a surface
// (`/en/mail/...`) answered by that surface's shell (the shipped `_redirects` rules), and anything
// else missing by `404.html`. The run's own `config.json` and `policy.json` are served in place of
// the release's, which stays untouched. It listens on 127.0.0.1 over HTTPS with the harness
// certificate, at an origin other than the edge stand-in's, so every JMAP call the browser makes is
// a cross-origin one, as on a real deployment.
import { existsSync, statSync } from "node:fs";
import path from "node:path";

import type { TlsFiles } from "../tls";

/** The security headers Lite's `_headers` sets on every response. */
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' https: data:; connect-src 'self' *; frame-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; media-src 'self' blob:",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

/** The surfaces whose deep links Lite's `_redirects` sends to the surface's shell. */
const SURFACES = new Set(["mail", "calendar", "contacts", "files", "settings"]);

/**
 * The file in `root` that answers `pathname`, and its status: the file itself, a directory's
 * `index.html`, a surface shell for a deep link (`/<locale>/<surface>/...`), or `404.html` with 404.
 * Never a path outside `root`.
 */
export const resolveStatic = (
  root: string,
  pathname: string
): { file: string; status: number } => {
  const notFound = { file: path.join(root, "404.html"), status: 404 };
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return notFound;
  }
  const file = path.join(root, path.normalize(decoded));
  if (!file.startsWith(`${root}${path.sep}`) && file !== root) {
    return notFound;
  }
  if (existsSync(file) && statSync(file).isFile()) {
    return { file, status: 200 };
  }
  const index = path.join(file, "index.html");
  if (existsSync(index)) {
    return { file: index, status: 200 };
  }
  const [locale, surface] = decoded.split("/").filter(Boolean);
  if (locale && surface && SURFACES.has(surface)) {
    const shell = path.join(root, locale, surface, "index.html");
    if (shell.startsWith(`${root}${path.sep}`) && existsSync(shell)) {
      return { file: shell, status: 200 };
    }
  }
  return notFound;
};

export interface StaticSite {
  origin: string;
  stop: () => Promise<void>;
}

/**
 * Serves the Lite release in `root`, with `overrides` (file name at the site root to its JSON
 * text) in place of the release's own files of that name.
 */
export const startStaticSite = (
  root: string,
  overrides: Record<string, string>,
  tls: TlsFiles
): StaticSite => {
  const site = Bun.serve({
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      const override = overrides[pathname.slice(1)];
      if (override !== undefined) {
        return new Response(override, {
          headers: {
            ...SECURITY_HEADERS,
            "cache-control": "no-store",
            "content-type": "application/json",
          },
        });
      }
      const { file, status } = resolveStatic(root, pathname);
      return new Response(Bun.file(file), {
        headers: SECURITY_HEADERS,
        status,
      });
    },
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(tls.certPath), key: Bun.file(tls.keyPath) },
  });
  return {
    origin: `https://localhost:${site.port}`,
    stop: async () => {
      await site.stop(true);
    },
  };
};
