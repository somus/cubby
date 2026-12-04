import type { DirectoryRpc } from "./contracts";
import { internalContext } from "./contracts";
import type { Env } from "./env";
import { directoryStub } from "./http/rpc";

export const scheduled = async (
  controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> => {
  const directory = directoryStub(env) as unknown as DirectoryRpc;
  await directory.runScheduled(
    internalContext(env.INTERNAL_MARKER, crypto.randomUUID()),
    controller.scheduledTime
  );
};
