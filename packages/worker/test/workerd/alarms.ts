/// <reference types="@cloudflare/vitest-plugin/types" />
// Running an object's alarm from a test while workerd fires the same alarms itself. A move's copy
// sets its next alarm for now and the Directory sets its own a second ahead; workerd runs them as
// they fall due, and while it runs one no alarm is scheduled. `runDurableObjectAlarm` then finds
// none and returns at once, so a test that counts its own runs counts the machine's speed. The
// handler called directly joins the run under way (a copy slice and a Directory job run each run
// one at a time), so every call here waits for at least one whole run.
import { runInDurableObject } from "cloudflare:test";

/**
 * Runs the object's alarm handler now and waits for it: when an alarm is scheduled (taking it, as
 * `runDurableObjectAlarm` does), or when `underWay` says a run of it may be going on without one.
 * True when the handler ran.
 */
const runAlarm = (
  stub: DurableObjectStub,
  underWay: (state: DurableObjectState) => boolean
): Promise<boolean> =>
  runInDurableObject(stub, async (instance, state) => {
    const scheduled = (await state.storage.getAlarm()) !== null;
    if (!(scheduled || underWay(state))) {
      return false;
    }
    if (scheduled) {
      await state.storage.deleteAlarm();
    }
    await instance.alarm?.();
    return true;
  });

/**
 * The Directory's alarm runs its due jobs whenever it is called: it always runs. A call that joins
 * the job run under way gets that run's clock, read before the test's last write (a move started
 * since is not yet due to it), so it runs once more: that run starts after the test's writes. A
 * second run after a fresh one would step a move further than the test asked for.
 */
export const runDirectoryAlarm = (stub: DurableObjectStub): Promise<boolean> =>
  runInDurableObject(stub, async (instance, state) => {
    const joins = (instance as unknown as { jobRun: unknown }).jobRun !== null;
    if ((await state.storage.getAlarm()) !== null) {
      await state.storage.deleteAlarm();
    }
    await instance.alarm?.();
    if (joins) {
      await instance.alarm?.();
    }
    return true;
  });

/**
 * A move target's alarm: also while its copy is under way, whose slices schedule each next one for
 * now. Before the copy starts and once it is copied, only a scheduled alarm runs.
 */
export const runTargetAlarm = (stub: DurableObjectStub): Promise<boolean> =>
  runAlarm(stub, (state) => {
    const [row] = state.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'do_move_import'"
      )
      .toArray();
    return (
      row !== undefined &&
      (JSON.parse(row.value) as { state: string }).state === "copying"
    );
  });

/**
 * An Account's alarm: its handler runs the due jobs as one queued operation whenever it is called,
 * after any run under way, so it always runs, and a test reads its progress from the jobs.
 */
export const runAccountAlarm = (stub: DurableObjectStub): Promise<boolean> =>
  runAlarm(stub, () => true);
