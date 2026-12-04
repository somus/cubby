// Which Push hubs get their User's own Mailbox and Email states (ADR 0015,
// docs/adr/0015-per-user-mailbox-state-and-buffered-limits.md; ADR 0024).
import type { Subscriber } from "@cubby/store";

import type { InternalContext } from "../contracts";

/** A registered hub, named by its User's id; `owner` is 1 for the Personal Account owner's. */
interface RegisteredHub {
  hubId: string;
  owner: number;
}

/**
 * Each hub that must get its User's own Mailbox and Email states, with that User's Subscriber: the
 * hubs of the Users whose own state moved (`moved`), or every hub after an Epoch change (`everyHub`), when a
 * User's own mark may pass the state every User sees. The owner's hub is the one registered as the
 * owner's, or the calling owner's.
 */
export const ownStateHubs = (
  hubs: readonly RegisteredHub[],
  moved: ReadonlySet<Subscriber>,
  everyHub: boolean,
  caller: Pick<InternalContext, "ownsAccount" | "userId">
): Map<string, Subscriber> => {
  const out = new Map<string, Subscriber>();
  for (const { hubId, owner } of hubs) {
    const subscriber =
      owner === 1 || (caller.ownsAccount === true && caller.userId === hubId)
        ? null
        : hubId;
    if (everyHub || moved.has(subscriber)) {
      out.set(hubId, subscriber);
    }
  }
  return out;
};
