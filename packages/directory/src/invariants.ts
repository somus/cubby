// Directory invariants.
// Each check returns one message per violation; an empty list means the Directory is sound.
import { violations as each } from "@cubby/sql";
import type { Db } from "@cubby/sql";

/** Every invariant violation in the current state. */
export const verifyInvariants = (db: Db): string[] => [
  // A Personal Account always keeps at least one Address.
  ...each<{ id: string }>(
    db,
    `SELECT id FROM accounts a WHERE kind = 'personal'
       AND NOT EXISTS (SELECT 1 FROM addresses WHERE accountId = a.id)`,
    (r) => `personal Account ${r.id} has no Address`
  ),
  // Every Address points at an existing Account and Domain.
  ...each<{ address: string }>(
    db,
    `SELECT address FROM addresses ad
     WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = ad.accountId)
        OR NOT EXISTS (SELECT 1 FROM domains WHERE id = ad.domainId)`,
    (r) => `Address ${r.address} points at a missing Account or Domain`
  ),
  // The Address key is the normalized `localPart@domain`, so no two rows share a normalized value.
  ...each<{ address: string }>(
    db,
    `SELECT ad.address FROM addresses ad JOIN domains d ON d.id = ad.domainId
     WHERE ad.address <> ad.localPart || '@' || d.name OR ad.address <> lower(ad.address)
        OR instr(ad.localPart, '+') > 0`,
    (r) => `Address ${r.address} is not normalized`
  ),
  ...each<{ address: string }>(
    db,
    `SELECT localPart || '@' || domainId AS address FROM addresses
     GROUP BY domainId, localPart HAVING count(*) > 1`,
    (r) => `Address ${r.address} appears twice`
  ),
  // Every Grant references an existing User and Account.
  ...each<{ id: string }>(
    db,
    `SELECT id FROM grants g
     WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = g.userId)
        OR NOT EXISTS (SELECT 1 FROM accounts WHERE id = g.accountId)`,
    (r) => `Grant ${r.id} references a missing User or Account`
  ),
  // Each Personal Account has exactly one owner, who is implicit: accounts.ownerUserId names a User
  // whose personalAccountId is this Account, and no Grant row exists for the owner.
  ...each<{ id: string }>(
    db,
    `SELECT a.id FROM accounts a
     WHERE (a.kind = 'personal') <> (a.ownerUserId IS NOT NULL)
        OR (a.kind = 'personal' AND NOT EXISTS
             (SELECT 1 FROM users u WHERE u.id = a.ownerUserId AND u.personalAccountId = a.id))`,
    (r) => `Account ${r.id} has a wrong owner`
  ),
  ...each<{ id: string }>(
    db,
    `SELECT u.id FROM users u
     WHERE NOT EXISTS (SELECT 1 FROM accounts a
                       WHERE a.id = u.personalAccountId AND a.ownerUserId = u.id AND a.kind = 'personal')`,
    (r) => `User ${r.id} does not own its Personal Account`
  ),
  ...each<{ id: string }>(
    db,
    `SELECT g.id FROM grants g JOIN accounts a ON a.id = g.accountId WHERE a.ownerUserId = g.userId`,
    (r) => `Grant ${r.id} duplicates the owner's implicit Grant`
  ),
  // Grants never involve a deleted Account or a deleted User.
  ...each<{ id: string }>(
    db,
    `SELECT g.id FROM grants g
       JOIN accounts a ON a.id = g.accountId
       JOIN users u ON u.id = g.userId
       JOIN accounts p ON p.id = u.personalAccountId
     WHERE a.disabled = 1 OR p.disabled = 1`,
    (r) => `Grant ${r.id} survives a deleted User or Account`
  ),
  // A share edge (ADR 0031) joins an existing User to an Account they do not own, and a deleted
  // User has none.
  ...each<{ userId: string; accountId: string }>(
    db,
    `SELECT e.userId, e.accountId FROM share_edges e
       LEFT JOIN users u ON u.id = e.userId
       LEFT JOIN accounts a ON a.id = e.accountId
       LEFT JOIN accounts p ON p.id = u.personalAccountId
     WHERE u.id IS NULL OR a.id IS NULL OR a.ownerUserId = e.userId OR p.disabled = 1`,
    (r) => `share edge ${r.userId} to ${r.accountId} is not a sharee's`
  ),
  // A User's primary Address belongs to their Personal Account.
  ...each<{ id: string }>(
    db,
    `SELECT u.id FROM users u
     WHERE NOT EXISTS (SELECT 1 FROM addresses
                       WHERE address = u.primaryAddress AND accountId = u.personalAccountId)`,
    (r) => `User ${r.id} has a primary Address outside its Personal Account`
  ),
  // App password hashes are unique (they are the lookup key).
  ...each<{ hash: string }>(
    db,
    "SELECT hash FROM app_passwords GROUP BY hash HAVING count(*) > 1",
    (r) => `app password hash ${r.hash} appears twice`
  ),
  // Only a deleted Account can be erasing.
  ...each<{ id: string }>(
    db,
    "SELECT id FROM accounts WHERE erasing = 1 AND disabled = 0",
    (r) => `Account ${r.id} is erasing but not deleted`
  ),
  // statusBeforeDegraded is set exactly while a Domain is degraded.
  ...each<{ id: string }>(
    db,
    `SELECT id FROM domains
     WHERE (status = 'degraded') <> (statusBeforeDegraded IS NOT NULL)`,
    (r) => `Domain ${r.id} has an inconsistent statusBeforeDegraded`
  ),
  // A Catch-all names an existing Account.
  ...each<{ id: string }>(
    db,
    `SELECT id FROM domains d WHERE catchAllAccountId IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = d.catchAllAccountId)`,
    (r) => `Domain ${r.id} has a missing Catch-all Account`
  ),
];
