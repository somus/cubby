// Push credential identity. A credential id names the credential a push connection or Web Push
// subscription was opened with, so revoking that credential ends them: `app:<app password id>` or
// `session:<SHA-256 of the domain-separated session token hash>`. It is derived from Directory
// rows, never from the secret; it is not a Directory lookup key and cannot authenticate anything.
import { appPasswordScope, sha256Hex } from "@cubby/directory";
import type { AppPasswordScope, Db } from "@cubby/directory";

const APP = "app:";
const SESSION = "session:";
const TICKET_TTL = 60_000;

/** Session token rows are keyed by their hash; the id is a further hash of it, domain separated. */
const sessionCredentialId = async (hash: string): Promise<string> =>
  `${SESSION}${await sha256Hex(`cubby push credential\n${hash}`)}`;

/** The credential id of a verified credential, by the hash of its secret. */
export const credentialIdFor = (
  db: Db,
  kind: "appPassword" | "sessionToken",
  hash: string
): Promise<string | undefined> => {
  if (kind === "sessionToken") {
    return sessionCredentialId(hash);
  }
  const [row] = db.exec<{ id: string }>(
    "SELECT id FROM app_passwords WHERE hash = ?",
    hash
  );
  return Promise.resolve(row ? `${APP}${row.id}` : undefined);
};

/**
 * The credential's kind, its label (an app password's) and its scope (ADR 0056 and ADR 0065, null for one
 * without) while it exists, belongs to the User and has not expired; false otherwise. Read-only:
 * unlike a request, a push revalidation does not renew an idle session token.
 */
export interface LiveCredential {
  kind: "appPassword" | "sessionToken";
  label: string | null;
  scope: AppPasswordScope | null;
}

export const liveCredential = async (
  db: Db,
  userId: string,
  credentialId: string,
  now: number
): Promise<LiveCredential | false> => {
  if (credentialId.startsWith(APP)) {
    const [row] = db.exec<{
      userId: string;
      label: string;
      readOnly: number;
      accountIdsJson: string | null;
      allowJson: string | null;
    }>(
      "SELECT userId, label, readOnly, accountIdsJson, allowJson FROM app_passwords WHERE id = ?",
      credentialId.slice(APP.length)
    );
    return row?.userId === userId
      ? { kind: "appPassword", label: row.label, scope: appPasswordScope(row) }
      : false;
  }
  if (!credentialId.startsWith(SESSION)) {
    return false;
  }
  const rows = db.exec<{ hash: string }>(
    "SELECT hash FROM session_tokens WHERE userId = ? AND expiresAt > ?",
    userId,
    now
  );
  for (const { hash } of rows) {
    // oxlint-disable-next-line no-await-in-loop -- a User holds few session tokens
    if ((await sessionCredentialId(hash)) === credentialId) {
      return { kind: "sessionToken", label: null, scope: null };
    }
  }
  return false;
};

/** Keeps the issuing credential beside a new ticket; stale entries go with each new ticket. */
export const putTicketCredential = (
  db: Db,
  token: string,
  credentialId: string,
  now: number
): void => {
  db.run("DELETE FROM do_ws_ticket_credentials WHERE expiresAt <= ?", now);
  db.run(
    "INSERT INTO do_ws_ticket_credentials (token, credentialId, expiresAt) VALUES (?, ?, ?)",
    token,
    credentialId,
    now + TICKET_TTL
  );
};

/** Removes and returns the ticket's credential id. */
export const takeTicketCredential = (
  db: Db,
  token: string
): string | undefined => {
  const [row] = db.exec<{ credentialId: string }>(
    "SELECT credentialId FROM do_ws_ticket_credentials WHERE token = ?",
    token
  );
  db.run("DELETE FROM do_ws_ticket_credentials WHERE token = ?", token);
  return row?.credentialId;
};
