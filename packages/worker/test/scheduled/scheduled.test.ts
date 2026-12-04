import { describe, expect, test, vi } from "vitest";

import type { DirectoryRpc } from "../../src/contracts";
import type { Env } from "../../src/env";
import { scheduled } from "../../src/scheduled";

describe("scheduled handler", () => {
  test("runs Directory maintenance at the scheduled timestamp, on a Directory created with its hint", async () => {
    const runScheduled = vi.fn(() => Promise.resolve());
    const get = vi.fn(() => ({ runScheduled }) as unknown as DirectoryRpc);
    const env = {
      DIRECTORY: { get, idFromName: (id: string) => id },
      DIRECTORY_LOCATION_HINT: "weur",
      INTERNAL_MARKER: "marker",
    } as unknown as Env;
    await scheduled(
      {
        cron: "*/5 * * * *",
        scheduledTime: 1_800_000_000_000,
      } as ScheduledController,
      env,
      {} as ExecutionContext
    );
    expect(runScheduled).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "marker", role: null, userId: null }),
      1_800_000_000_000
    );
    // A cron tick may be the Directory's first call, so it places the object too.
    expect(get).toHaveBeenCalledWith("directory", { locationHint: "weur" });
  });
});
