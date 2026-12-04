// The tagged refusals of a DAV request body. Each maps to one HTTP answer, which the Worker writes:
// MalformedXml and InvalidDavRequest are 400, DavLimitExceeded is 413, and FailedPrecondition is
// 403 with a DAV:error body naming its condition (RFC 4918 §16).
/* oxlint-disable unicorn/throw-new-error, max-classes-per-file -- the tagged refusals of a body; TaggedError(tag) is a class factory, not a thrown error */
import { TaggedError } from "@cubby/result";

import type { Name } from "./names";

/** The body is not well-formed XML, or uses what the parser refuses (a DOCTYPE, an entity). */
export class MalformedXml extends TaggedError("malformedXml")<{
  description: string;
  /** The offset in the decoded text where the parser stopped. */
  offset: number;
}> {}

/** The body passes one of `LIMITS`: its bytes, its depth, its elements or a multiget's hrefs. */
export class DavLimitExceeded extends TaggedError("davLimitExceeded")<{
  limit: "body" | "depth" | "elements" | "hrefs";
}> {}

/** Well-formed XML that is not the request the method or report defines. */
export class InvalidDavRequest extends TaggedError("invalidDavRequest")<{
  description: string;
}> {}

/** A request the server refuses under a named precondition, such as `CALDAV:supported-filter`. */
export class FailedPrecondition extends TaggedError("failedPrecondition")<{
  condition: Name;
  description: string;
}> {}

/** Every refusal a request reader returns. */
export type DavRequestError =
  | DavLimitExceeded
  | FailedPrecondition
  | InvalidDavRequest;
