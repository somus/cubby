// @cubby/jmap: the JMAP method layer over one Account store.
export {
  isReadOnly,
  jsonSizer,
  overBudget,
  RESPONSE_BUDGET,
  RESPONSES_START,
  tupleSize,
} from "./core/budget";
export {
  MAX_BUFFERED,
  MAX_DRAFT_ATTACHMENTS,
  MAX_STREAMED,
} from "./core/buffered";
export {
  admits,
  knownParts,
  parseAllowance,
  parseBound,
  parseSpent,
  settleParse,
  takeParse,
} from "./core/parse-allowance";
export type { ParseAllowance } from "./core/parse-allowance";
export {
  allowsNoWrite,
  ceilingOf,
  lacking,
  mailboxCeiling,
  restrictedRefusal,
} from "./core/permissions";
export { handleRequest, runRequest } from "./core/dispatch";
export type { RequestScope, ServerConfig } from "./core/dispatch";
export { CORE } from "./core/echo";
export { jmapError, problem } from "./core/errors";
export type { JmapError, RequestProblem } from "./core/errors";
export { requestFrom } from "./core/request";
export { resolveReferences } from "./core/refs";
export type { JmapRequest, JmapResponse } from "./core/request";
export {
  STREAM_FLOOR_RATE,
  StreamDeadlineError,
  streamDeadline,
  UploadDigestError,
} from "./core/blob-errors";
export { DEFAULT_LIMITS } from "./core/types";
export type {
  AccountBinding,
  Args,
  BlobAccess,
  ImportHooks,
  Limits,
  MethodContext,
  MethodDefinition,
  MethodNeeds,
  MethodResult,
  MimeBuilder,
  PreparedImports,
  PreparedMessage,
  RemoteAccount,
  StreamedMessage,
} from "./core/types";
export { READ_NEEDS } from "./core/types";
export { bufferedLimits, MAX_DATA_SOURCES } from "./mail/blob";
export { CONTACTS } from "./contacts/address-book";
export { CALENDARS, CALENDARS_PARSE } from "./calendars/calendar";
export {
  destroyEventOriginals,
  readSourceEvents,
} from "./calendars/calendar-event-copy";
export { COLLATIONS } from "./mail/collation";
export { MAIL, setResponse, stateOf, utcDate } from "./mail/common";
export {
  destroyCardOriginals,
  readSourceCards,
} from "./contacts/contact-card-copy";
export {
  destroyOriginals,
  emailHolding,
  ImportItem,
  importLimit,
  pastImportLimit,
  retryLater,
  streamRefusal,
  UNPLANNABLE,
} from "./mail/email-import";
export {
  EMAIL_PUSH,
  emailPushMatches,
  validEmailPushFilter,
  validEmailPushProperties,
} from "./mail/email-push";
export { mimeBuilder } from "./mail/email-build";
export { checkImportCreate } from "./mail/import";
export { overQuota, restoreDraft, storeMessage } from "./mail/email-store";
export { SUBMISSION } from "./mail/identity";
export { CUBBY_EXT } from "./mail/share";
export { MAIL_SHARE } from "./mail/sharing";
export { MAX_SIEVE_NAME_BYTES } from "./mail/sieve";
export {
  availabilityArgs,
  availabilityList,
  MAX_AVAILABILITY_DAYS,
  MAX_AVAILABILITY_DURATION,
  PRINCIPALS_AVAILABILITY,
} from "./principals/availability";
export {
  GRANT_METHODS,
  GRANTS,
  grantPlan,
  OWNER_GRANT_ID,
} from "./principals/grant";
export type { GrantPlan, GrantWrite } from "./principals/grant";
export {
  PRINCIPAL_METHODS,
  PRINCIPALS,
  PRINCIPALS_OWNER,
} from "./principals/principal";
export type { Listing } from "./principals/principal";
export {
  bodyOverSendLimit,
  MAX_SEND_ATTACHMENTS,
} from "./mail/submission-rewrite";
export { statesMovedSince, statesOf } from "./mail/state";
export { CAPABILITIES, isReadOnlyMethod, mayUpload, METHODS } from "./methods";
