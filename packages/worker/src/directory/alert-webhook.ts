// The alert webhook. Its URL is a secret setting an Operator writes, so it
// is checked on write and again before each post: https only, no credentials in the URL, and the
// post never follows a redirect, so the alert body cannot be bounced to another host. The post has a
// deadline and its response body is never read, so a stalled destination cannot hold up the alert
// mail or the Directory's next maintenance run.
import { withTimeout } from "../timeout";

/** How long one webhook post may take, the same deadline as a Web Push post. */
const ALERT_WEBHOOK_TIMEOUT_MS = 10_000;

/** The setting that holds the alert webhook's URL. */
export const ALERT_WEBHOOK_KEY = "alertWebhookUrl";

/** What a valid alert webhook URL is, for error messages. */
export const ALERT_WEBHOOK_EXPECTED = "an https: URL without credentials";

/** Whether `value` is an acceptable alert webhook URL. */
export const validAlertWebhook = (value: string): boolean => {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname !== "" &&
    url.username === "" &&
    url.password === ""
  );
};

const ignoreCancelFailure = (): null => null;

/**
 * Posts one alert. A refused URL, a redirect, any other non-2xx answer or no answer within
 * {@link ALERT_WEBHOOK_TIMEOUT_MS} throws. The response body is cancelled unread either way.
 */
export const postAlertWebhook = async (
  url: string,
  body: unknown
): Promise<void> => {
  if (!validAlertWebhook(url)) {
    throw new Error(
      `Directory alert webhook URL must be ${ALERT_WEBHOOK_EXPECTED}`
    );
  }
  let response: Response;
  try {
    response = await withTimeout(ALERT_WEBHOOK_TIMEOUT_MS, (signal) =>
      fetch(url, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
        redirect: "manual",
        signal,
      })
    );
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(
        `Directory alert webhook did not answer within ${ALERT_WEBHOOK_TIMEOUT_MS / 1000} s`,
        { cause: error }
      );
    }
    throw error;
  }
  try {
    if (!response.ok) {
      throw new Error(
        response.status >= 300 && response.status < 400
          ? "Directory alert webhook redirected; redirects are not followed"
          : "Directory alert webhook failed"
      );
    }
  } finally {
    // Never read: a destination that streams forever must not hold the connection open. A failed
    // cancel changes nothing about the post, so it neither fails a 2xx nor hides the real error.
    await response.body?.cancel().catch(ignoreCancelFailure);
  }
};
