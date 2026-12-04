// Global setup of the Workers project: a fake IMAP server in Node that tests in workerd reach over
// `connect()` of `cloudflare:sockets` at 127.0.0.1 and the provided port, and an HTTP port that
// answers how many connections the server holds: `/connections` at once, `/idle` once none is left.
import { once } from "node:events";
import { createServer } from "node:http";

import type { TestProject } from "vitest/node";

import { startFakeImap } from "./fake-imap";

declare module "vitest" {
  export interface ProvidedContext {
    fakeImapPort: number;
    fakeImapControlPort: number;
  }
}

export default async function setup(project: TestProject) {
  const fake = await startFakeImap([], { count: 3 });
  const control = createServer(async (request, response) => {
    if (request.url === "/idle") {
      await fake.waitForNoConnections();
    }
    response.end(String(fake.connections()));
  });
  control.listen(0, "127.0.0.1");
  await once(control, "listening");
  const address = control.address();
  project.provide("fakeImapPort", fake.port);
  project.provide(
    "fakeImapControlPort",
    typeof address === "object" && address ? address.port : 0
  );
  return async () => {
    control.close();
    await fake.close();
  };
}
