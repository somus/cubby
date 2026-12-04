// The calls `bun run test:import-dovecot` makes to the Worker: JMAP as a User, the admin API as the
// Operator, and waiting on an Import (see import-dovecot.ts).
/* oxlint-disable no-await-in-loop, no-console -- polls one request at a time and prints progress */
import { USING } from "../seed";
import type { SeededUser } from "../seed";
import type { DevServer } from "../server";

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

export const log = (line: string) => console.log(`[import-dovecot] ${line}`);

export type Import = Record<string, unknown>;

export const jmap = async (
  server: DevServer,
  user: SeededUser,
  calls: unknown[]
): Promise<[string, Record<string, unknown>][]> => {
  const response = await server.request("/jmap/api", {
    body: JSON.stringify({
      methodCalls: calls,
      using: [...USING, "urn:ietf:params:jmap:quota", "urn:cubby:ext"],
    }),
    headers: {
      authorization: `Bearer ${user.appPassword}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const body = (await response.json()) as {
    methodResponses: [string, Record<string, unknown>][];
  };
  return body.methodResponses;
};

/** One admin API call as the Operator; the parsed body. */
export const admin = async (
  server: DevServer,
  operator: string,
  method: string,
  pathname: string,
  body: unknown = {}
): Promise<Record<string, unknown>> => {
  const response = await server.request(pathname, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
    },
    method,
  });
  return (await response.json()) as Record<string, unknown>;
};

/** The Account's newest Import. */
export const latestImport = async (
  server: DevServer,
  operator: string,
  accountId: string
): Promise<Import> => {
  const { imports } = (await admin(
    server,
    operator,
    "POST",
    `/admin/accounts/${accountId}/import/status`
  )) as { imports: Import[] };
  return imports.at(-1) ?? {};
};

const describe = (current: Import): string =>
  `status ${String(current.status)}: imported ${String(current.imported)}, duplicates ${String(current.duplicates)}, skipped ${String(current.skipped)}`;

/**
 * Polls the Account's newest Import until `until` holds, printing each new state; every state seen
 * is passed to `seen`. Throws after `timeoutMs`.
 */
export const waitForImport = async (
  server: DevServer,
  operator: string,
  accountId: string,
  until: (current: Import) => boolean,
  seen: (current: Import) => void = () => null,
  timeoutMs = 300_000
): Promise<Import> => {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const current = await latestImport(server, operator, accountId);
    seen(current);
    const line = describe(current);
    if (line !== last) {
      log(line);
      last = line;
    }
    if (until(current)) {
      return current;
    }
    await Bun.sleep(200);
  }
  throw new Error(
    `the Import did not reach the awaited state in ${timeoutMs / 1000} s`
  );
};

export const ended = (current: Import): boolean =>
  ["completed", "failed", "canceled"].includes(String(current.status));

/** Moves the user's Import to `status` with Import/set. */
export const setStatus = async (
  server: DevServer,
  user: SeededUser,
  importId: string,
  status: string
): Promise<Record<string, unknown>> => {
  const [response] = await jmap(server, user, [
    [
      "Import/set",
      { accountId: user.accountId, update: { [importId]: { status } } },
      "s",
    ],
  ]);
  return response?.[1] ?? {};
};
