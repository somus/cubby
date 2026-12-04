import { expect, test, vi } from "vitest";

import type { AccountRpc } from "../../src/contracts";
import { internalContext } from "../../src/contracts";
import { removeAddressIdentities } from "../../src/directory/identities";

test("removes only Identities using the removed Address and uses an internal admin context", async () => {
  const jmap = vi
    .fn()
    .mockResolvedValueOnce({
      methodResponses: [
        [
          "Identity/get",
          {
            list: [
              { email: "old@example.com", id: "old" },
              { email: "keep@example.com", id: "keep" },
            ],
          },
          "identities",
        ],
      ],
    })
    .mockResolvedValueOnce({
      methodResponses: [
        ["Identity/set", { destroyed: ["old"] }, "remove-identities"],
      ],
    });
  await removeAddressIdentities(
    { jmap } as unknown as AccountRpc,
    internalContext("marker", "request", "operator"),
    "account",
    "old@example.com"
  );
  expect(jmap).toHaveBeenLastCalledWith(
    expect.objectContaining({ marker: "marker", role: "admin" }),
    expect.objectContaining({
      methodCalls: [
        [
          "Identity/set",
          { accountId: "account", destroy: ["old"] },
          "remove-identities",
        ],
      ],
    })
  );
});

test("matches an Identity created with different casing", async () => {
  const jmap = vi
    .fn()
    .mockResolvedValueOnce({
      methodResponses: [
        [
          "Identity/get",
          {
            list: [
              { email: "Old.Name@Example.COM", id: "mixed" },
              { email: "other@example.com", id: "keep" },
            ],
          },
          "identities",
        ],
      ],
    })
    .mockResolvedValueOnce({
      methodResponses: [
        ["Identity/set", { destroyed: ["mixed"] }, "remove-identities"],
      ],
    });
  await removeAddressIdentities(
    { jmap } as unknown as AccountRpc,
    internalContext("marker", "request", "operator"),
    "account",
    "old.name@example.com"
  );
  expect(jmap).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      methodCalls: [
        [
          "Identity/set",
          { accountId: "account", destroy: ["mixed"] },
          "remove-identities",
        ],
      ],
    })
  );
});
