// Core/echo (RFC 8620 §4): returns its arguments unchanged.
import { Result } from "@cubby/result";

import type { MethodDefinition } from "./types";

export const CORE = "urn:ietf:params:jmap:core";

export const coreMethods: Record<string, MethodDefinition> = {
  "Core/echo": {
    capability: CORE,
    handler: (args) => Result.ok(args),
    kind: "plain",
    // Echo reads nothing of an Account.
    needs: { all: [] },
    readOnly: true,
  },
};
