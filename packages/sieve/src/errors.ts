import { InvalidSieve } from "@cubby/result";

/** RFC 9661 `invalidSieve`, defined in the shared result package (ADR 0010). */
export { InvalidSieve } from "@cubby/result";

export const invalidSieve = (
  position: { line: number; column: number },
  description: string
): InvalidSieve =>
  new InvalidSieve({
    column: position.column,
    description,
    line: position.line,
  });
