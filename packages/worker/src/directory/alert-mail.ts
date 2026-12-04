import type { AlertMail } from "./jobs";

/** Header values are folded to one line of printable ASCII. */
const header = (value: string): string =>
  value.replaceAll(/[\r\n]+/gu, " ").replaceAll(/[^ -~]/gu, "?");

/** A plain-text RFC 5322 message for one alert mail. */
export const alertMessage = (mail: AlertMail, now: number): string => {
  const domain = mail.from.split("@")[1] ?? "localhost";
  return [
    `From: ${header(mail.from)}`,
    `To: ${header(mail.to)}`,
    `Subject: ${header(mail.subject)}`,
    `Date: ${new Date(now).toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${header(domain)}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "Auto-Submitted: auto-generated",
    "",
    mail.text.replaceAll(/\r?\n/gu, "\r\n"),
    "",
  ].join("\r\n");
};
