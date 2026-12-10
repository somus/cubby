// Grant/get, /changes and /set (`urn:cubby:ext:grants`, ADR 0069), over the list of an Account's
// Grants the caller supplies: the edge answers them from the Directory, as Principal's (ADR 0031).
// This module reads and plans; the edge writes each planned change through the admin API's Grant
// routes, so a Grant/set is checked, audited and pushed as `/admin/grants` is.
import type { Role } from "@cubby/model";
import { Result } from "@cubby/result";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { JmapError } from "../core/errors";
import type { Args } from "../core/types";
import { Id, invalidObject } from "../mail/common";
import { changes, getHandler, setArgs } from "./principal";
import type { Listing } from "./principal";

export const GRANTS = "urn:cubby:ext:grants";

/**
 * The id of a Personal Account owner's implicit admin Grant, which the Directory does not store: no
 * stored Grant's id is this short.
 */
export const OWNER_GRANT_ID = "owner";

const ROLES: readonly Role[] = ["reader", "member", "admin"];

const GRANT_PROPERTIES = new Set([
  "id",
  "principalId",
  "email",
  "name",
  "role",
  "isOwner",
]);

type Handler = (args: Args, listing: Listing) => Result<Args, JmapError>;

/** The read methods the edge answers under `urn:cubby:ext:grants`, by name. */
export const GRANT_METHODS: Readonly<Record<string, Handler>> = {
  // Grants keep no history: only the current state's changes are known, as Principal's (SH2).
  "Grant/changes": changes,
  "Grant/get": getHandler(GRANT_PROPERTIES),
};

/** One change a Grant/set asks for, once its object passed the checks the list can make. */
export type GrantWrite =
  | { kind: "create"; creationId: string; principalId: string; role: Role }
  | { kind: "update"; id: string; role: Role }
  | { kind: "destroy"; id: string };

/** A Grant/set's planned changes, and the objects already refused. */
export interface GrantPlan {
  writes: GrantWrite[];
  notCreated: Record<string, JmapError>;
  notUpdated: Record<string, JmapError>;
  notDestroyed: Record<string, JmapError>;
}

const RoleValue = z.enum(ROLES);
const CreateObject = z.strictObject({ principalId: Id, role: RoleValue });
const UpdatePatch = z.strictObject({ role: RoleValue });

const OWNER_REFUSED = jmapError(
  "forbidden",
  "the owner holds an implicit admin Grant, which cannot be changed"
);

const planCreates = (
  plan: GrantPlan,
  create: Record<string, unknown>,
  listing: Listing
): void => {
  for (const [creationId, object] of Object.entries(create)) {
    const checked = CreateObject.safeParse(object);
    if (!checked.success) {
      plan.notCreated[creationId] = invalidObject(checked.error);
      continue;
    }
    const held = listing.objects.find(
      (grant) => grant.principalId === checked.data.principalId
    );
    if (held) {
      plan.notCreated[creationId] = jmapError(
        "alreadyExists",
        "the Principal already holds a Grant on this Account; update its role",
        { existingId: String(held.id) }
      );
      continue;
    }
    plan.writes.push({ creationId, kind: "create", ...checked.data });
  }
};

/** Why an update or destroy of `id` is refused before it is written, if it is. */
const refusalOf = (
  byId: ReadonlyMap<string, Args>,
  id: string
): JmapError | undefined => {
  const grant = byId.get(id);
  if (!grant) {
    return jmapError("notFound");
  }
  return grant.isOwner === true ? OWNER_REFUSED : undefined;
};

/**
 * Plans a Grant/set over the Account's Grants (`listing`): a create names a `principalId` and a
 * `role` and nothing else, an update changes the `role` alone, and the owner's implicit Grant is
 * neither changed nor destroyed. A Principal already holding a Grant is `alreadyExists`; an id the
 * list lacks is `notFound`. Whether the caller may write at all is the edge's.
 */
export const grantPlan = (
  args: Args,
  listing: Listing
): Result<GrantPlan, JmapError> => {
  const parsed = setArgs(args, listing);
  if (parsed.isErr()) {
    return parsed;
  }
  const { create, update, destroy } = parsed.value;
  const byId = new Map(
    listing.objects.map((grant) => [String(grant.id), grant])
  );
  const plan: GrantPlan = {
    notCreated: {},
    notDestroyed: {},
    notUpdated: {},
    writes: [],
  };
  planCreates(plan, create ?? {}, listing);
  for (const [id, patch] of Object.entries(update ?? {})) {
    const refused = refusalOf(byId, id);
    const checked = UpdatePatch.safeParse(patch);
    if (refused) {
      plan.notUpdated[id] = refused;
    } else if (checked.success) {
      plan.writes.push({ id, kind: "update", role: checked.data.role });
    } else {
      plan.notUpdated[id] = invalidObject(checked.error);
    }
  }
  for (const id of destroy ?? []) {
    const refused = refusalOf(byId, id);
    if (refused) {
      plan.notDestroyed[id] = refused;
    } else {
      plan.writes.push({ id, kind: "destroy" });
    }
  }
  return Result.ok(plan);
};
