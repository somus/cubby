/**
 * The JMAP methods that write Share rows: Share/set, and EmailSubmission/set through its attachment
 * share links. Alarms snapshot Shares on their own; deleteAll posts nothing, as the Directory's
 * tokens go with the Account's row. A method that starts writing Shares must be added here, or its
 * changes never reach the Directory's share tokens; an unlisted change is logged as
 * `shareChangeUnposted`.
 */
export const SHARE_WRITING_METHODS: ReadonlySet<string> = new Set([
  "Share/set",
  "EmailSubmission/set",
]);
