// EmailPush objects (draft-ietf-jmap-emailpush-03 §3), packed to fit one Web Push message.
import { MAX_WEB_PUSH_PLAINTEXT_BYTES } from "./crypto";

export interface EmailPushFrame {
  "@type": "EmailPush";
  accountId: string;
  emails: Record<string, unknown>[];
  state: string;
}

const encoder = new TextEncoder();

const fits = (frame: EmailPushFrame): boolean =>
  encoder.encode(JSON.stringify(frame)).length <= MAX_WEB_PUSH_PLAINTEXT_BYTES;

/**
 * The requested properties of an Email as Email/get returned it, in the order the EmailPushConfig
 * lists them (§3: "Properties MUST be added to this object in the order defined in the properties
 * array"). Email/get's own `id` is left out unless requested.
 */
export const requested = (
  email: Record<string, unknown>,
  properties: readonly string[]
): Record<string, unknown> =>
  Object.fromEntries(
    properties
      .filter((property) => Object.hasOwn(email, property))
      .map((property) => [property, email[property]])
  );

/**
 * The Emails as few EmailPush objects as fit the push channel, in order: each Email joins the last
 * object when it fits whole, else starts the next. An Email too large alone keeps its properties in
 * order, each left out when adding it would pass the limit (§3).
 */
export const emailPushFrames = (
  accountId: string,
  state: string,
  emails: readonly Record<string, unknown>[]
): EmailPushFrame[] => {
  const frames: EmailPushFrame[] = [];
  const empty = (): EmailPushFrame => ({
    "@type": "EmailPush",
    accountId,
    emails: [],
    state,
  });
  let current = empty();
  for (const email of emails) {
    const joined = { ...current, emails: [...current.emails, email] };
    if (fits(joined)) {
      current = joined;
      continue;
    }
    if (current.emails.length > 0) {
      frames.push(current);
      current = empty();
    }
    const truncated: Record<string, unknown> = {};
    for (const [property, value] of Object.entries(email)) {
      truncated[property] = value;
      if (!fits({ ...current, emails: [truncated] })) {
        Reflect.deleteProperty(truncated, property);
      }
    }
    current = { ...current, emails: [truncated] };
  }
  if (current.emails.length > 0) {
    frames.push(current);
  }
  return frames;
};
