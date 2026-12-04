import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** A throwaway CA and one leaf certificate it signed, as files and as PEM text. */
export interface TlsFiles {
  ca: string;
  caPath: string;
  certPath: string;
  keyPath: string;
}

const openssl = async (args: string[]): Promise<void> => {
  const child = Bun.spawn(["openssl", ...args], {
    stderr: "pipe",
    stdout: "ignore",
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`openssl ${args[0]} failed: ${stderr.trim()}`);
  }
};

const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];

/**
 * Generates a fresh local CA and a leaf certificate for `localhost`, the loopback addresses and
 * `extraHosts`, valid for two days. The CA goes to `NODE_EXTRA_CA_CERTS` for the suite and for
 * workerd (Miniflare reads the same variable), so nothing is trusted system-wide.
 */
export const createTls = async (
  dir: string,
  extraHosts: string[]
): Promise<TlsFiles> => {
  await mkdir(dir, { recursive: true });
  const file = (name: string) => path.join(dir, name);
  await openssl([
    "req",
    "-x509",
    ...EC,
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=Cubby conformance CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
  ]);
  await openssl([
    "req",
    ...EC,
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-keyout",
    file("leaf.key"),
    "-out",
    file("leaf.csr"),
  ]);
  const names = [
    "DNS:localhost",
    "IP:127.0.0.1",
    "IP:::1",
    ...extraHosts.map((host) => `DNS:${host}`),
  ];
  await writeFile(
    file("leaf.ext"),
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      // Python 3.13's default context verifies strictly and refuses a leaf without these.
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid,issuer",
      `subjectAltName=${names.join(",")}`,
      "",
    ].join("\n")
  );
  await openssl([
    "x509",
    "-req",
    "-days",
    "2",
    "-in",
    file("leaf.csr"),
    "-CA",
    file("ca.pem"),
    "-CAkey",
    file("ca.key"),
    "-CAcreateserial",
    "-extfile",
    file("leaf.ext"),
    "-out",
    file("leaf.pem"),
  ]);
  return {
    ca: await readFile(file("ca.pem"), "utf-8"),
    caPath: file("ca.pem"),
    certPath: file("leaf.pem"),
    keyPath: file("leaf.key"),
  };
};
