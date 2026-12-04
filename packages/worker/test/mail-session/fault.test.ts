import { expect, test } from "vitest";

import { faultOf } from "../../src/mail-session/session";

test("a fault's log fields keep the error's name and message, without addresses or URLs", () => {
  const error = new TypeError(
    "refused <alice@example.com> and bob@example.org at https://push.example/t/SECRET?k=1"
  );
  expect(faultOf(error)).toEqual({
    error: "TypeError",
    message: "refused [redacted] and [redacted] at [redacted]",
  });
  expect(faultOf("plain")).toEqual({ error: "Error", message: "plain" });
});
