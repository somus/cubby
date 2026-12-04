// JMAP state strings over the store's change positions (ADR 0007,
// docs/adr/0007-state-strings-carry-an-epoch.md): `<epoch>.<changeId>`, or inside a change id too
// large for one page, `<epoch>.<changeId>.<rowsDelivered>`.
import { CannotCalculateChanges, Result } from "@cubby/result";
import type { InvalidArguments } from "@cubby/result";
import { EVERY_USER } from "@cubby/store";
import type {
  AccountStore,
  ChangeMark,
  ChangePosition,
  ChangeType,
  StateView,
} from "@cubby/store";

export interface ChangesResult {
  oldState: string;
  newState: string;
  hasMoreChanges: boolean;
  created: string[];
  updated: string[];
  destroyed: string[];
}

const STATE =
  /^(?<epoch>\d{1,16})\.(?<change>\d{1,16})(?:\.(?<offset>\d{1,16}))?$/u;

export const formatState = ({ epoch, changeId, offset }: ChangePosition) =>
  offset === null ? `${epoch}.${changeId}` : `${epoch}.${changeId}.${offset}`;

export const parseState = (
  state: string
): Result<ChangePosition, CannotCalculateChanges> => {
  const groups = STATE.exec(state)?.groups;
  if (!groups) {
    return Result.err(
      new CannotCalculateChanges({ description: "malformed state" })
    );
  }
  return Result.ok({
    changeId: Number(groups.change),
    epoch: Number(groups.epoch),
    offset: groups.offset === undefined ? null : Number(groups.offset),
  });
};

/**
 * The change id of a state, read from its leading `<epoch>.<changeId>` alone; undefined when it has
 * none. The query floor and the Quota limit mark judge a state this way and leave a malformed one
 * to /changes.
 */
export const stateChangeId = (state: string): number | undefined => {
  const change = /^\d+\.(?<change>\d+)/u.exec(state)?.groups?.change;
  return change === undefined ? undefined : Number(change);
};

/**
 * Refuses a `sinceQueryState` from before the type's query floor (`AccountStore.checkQueryFloor`);
 * a state with no readable change id is left to /changes.
 */
export const checkQueryState = (
  store: AccountStore,
  type: ChangeType,
  sinceQueryState: string
): Result<void, CannotCalculateChanges> => {
  const since = stateChangeId(sinceQueryState);
  return since === undefined ? Result.ok() : store.checkQueryFloor(type, since);
};

/** Every push type's state in one read (`AccountStore.changePositions`). */
export const statesOf = (
  store: AccountStore,
  view: StateView = EVERY_USER
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(store.changePositions(view)).map(([type, position]) => [
      type,
      formatState(position),
    ])
  );

/**
 * The states every User sees of the push types that moved after `since`
 * (`AccountStore.changePositionsSince`), with the mark they stand at: each type a later commit wrote
 * a Change of, whose position is past the counter at `since`, or every type in a new Epoch.
 */
export const statesMovedSince = (
  store: AccountStore,
  since: ChangeMark
): { mark: ChangeMark; changed: Record<string, string> } => {
  const { mark, positions } = store.changePositionsSince(since);
  const newEpoch = mark.epoch !== since.epoch;
  return {
    changed: Object.fromEntries(
      Object.entries(positions ?? {})
        .filter(([, position]) => newEpoch || position.changeId > since.counter)
        .map(([type, position]) => [type, formatState(position)])
    ),
    mark,
  };
};

/** Changes of `type` since `sinceState`, collapsed per object: the /changes response body. */
export const getChanges = (
  store: AccountStore,
  type: ChangeType,
  sinceState: string,
  maxChanges: number,
  view: StateView = EVERY_USER,
  pageOf: (
    since: ChangePosition,
    maxChanges: number
  ) => ReturnType<AccountStore["changesSince"]> = (since, max) =>
    store.changesSince(type, since, max, view)
): Result<ChangesResult, CannotCalculateChanges | InvalidArguments> => {
  const since = parseState(sinceState);
  if (since.isErr()) {
    return since;
  }
  const page = pageOf(since.value, maxChanges);
  if (page.isErr()) {
    return page;
  }
  const changes = {
    created: page.value.created,
    destroyed: page.value.destroyed,
    hasMoreChanges: page.value.hasMore,
    oldState: sinceState,
    updated: page.value.updated,
  };
  // newState goes last, where the response has always carried it.
  return Result.ok({ ...changes, newState: formatState(page.value.next) });
};
