// Identity rows (RFC 8621 Identity). The Account store wraps these in
// transactions and Change rows; validating the address against the Directory is the caller's job.
import type { MailAddress } from "@cubby/model";
import { InvalidProperties, Panic, Result } from "@cubby/result";
import type { Db } from "@cubby/sql";

export interface IdentityView {
  id: string;
  email: string;
  name: string;
  replyTo: MailAddress[] | null;
  bcc: MailAddress[] | null;
  textSignature: string;
  htmlSignature: string;
  mayDelete: boolean;
}

/** The properties a client may change after creation. `email` is immutable. */
export interface IdentityPatch {
  name?: string;
  replyTo?: MailAddress[] | null;
  bcc?: MailAddress[] | null;
  textSignature?: string;
  htmlSignature?: string;
}

export interface IdentityInput extends IdentityPatch {
  email: string;
  mayDelete?: boolean;
}

interface IdentityRow {
  id: number;
  email: string;
  name: string;
  replyToJson: string | null;
  bccJson: string | null;
  textSignature: string;
  htmlSignature: string;
  mayDelete: number;
}

const view = (row: IdentityRow): IdentityView => ({
  bcc: row.bccJson === null ? null : (JSON.parse(row.bccJson) as MailAddress[]),
  email: row.email,
  htmlSignature: row.htmlSignature,
  id: String(row.id),
  mayDelete: row.mayDelete === 1,
  name: row.name,
  replyTo:
    row.replyToJson === null
      ? null
      : (JSON.parse(row.replyToJson) as MailAddress[]),
  textSignature: row.textSignature,
});

const json = (list: MailAddress[] | null): string | null =>
  list === null ? null : JSON.stringify(list);

export const listIdentityRows = (db: Db): IdentityView[] =>
  db.exec<IdentityRow>("SELECT * FROM identities ORDER BY id").map(view);

export const identityRow = (db: Db, id: number): IdentityView | null => {
  const [row] = db.exec<IdentityRow>(
    "SELECT * FROM identities WHERE id = ?",
    id
  );
  return row ? view(row) : null;
};

/** Inserts an Identity created at `changeId` and returns its id. */
export const insertIdentity = (
  db: Db,
  changeId: number,
  input: IdentityInput
): Result<number, InvalidProperties> => {
  const email = input.email.trim();
  if (email === "") {
    return Result.err(
      new InvalidProperties({
        description: "email is required",
        properties: ["email"],
      })
    );
  }
  const [row] = db.exec<{ id: number }>(
    `INSERT INTO identities (email, name, replyToJson, bccJson, textSignature, htmlSignature, mayDelete,
       createdChange, updatedChange)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    email,
    input.name ?? "",
    json(input.replyTo ?? null),
    json(input.bcc ?? null),
    input.textSignature ?? "",
    input.htmlSignature ?? "",
    Number(input.mayDelete ?? true),
    changeId,
    changeId
  );
  if (!row) {
    throw new Panic({ message: "identity insert returned no row" });
  }
  return Result.ok(row.id);
};

/** The patched Identity, or null when the patch changes nothing. */
export const patchIdentity = (
  current: IdentityView,
  patch: IdentityPatch
): IdentityView | null => {
  const next: IdentityView = {
    ...current,
    bcc: patch.bcc === undefined ? current.bcc : patch.bcc,
    htmlSignature: patch.htmlSignature ?? current.htmlSignature,
    name: patch.name ?? current.name,
    replyTo: patch.replyTo === undefined ? current.replyTo : patch.replyTo,
    textSignature: patch.textSignature ?? current.textSignature,
  };
  return JSON.stringify(next) === JSON.stringify(current) ? null : next;
};

export const writeIdentity = (
  db: Db,
  changeId: number,
  identity: IdentityView
): void => {
  db.run(
    `UPDATE identities SET name = ?, replyToJson = ?, bccJson = ?, textSignature = ?, htmlSignature = ?,
       updatedChange = ? WHERE id = ?`,
    identity.name,
    json(identity.replyTo),
    json(identity.bcc),
    identity.textSignature,
    identity.htmlSignature,
    changeId,
    Number(identity.id)
  );
};
