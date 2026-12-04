// The inbound messages the real-client runs deliver before starting a client: plain text, HTML
// only, multipart with an attachment, and non-ASCII headers and body. Each has a distinct subject
// and a word only its body contains, so a check can find it on the server, on screen and by search.

export interface FixtureMessage {
  key: string;
  from: string;
  subject: string;
  /** Text the client must show when the message is read (after decoding). */
  bodyText: string;
  /** A word that appears only in this message's body, for body search. */
  bodyWord: string;
  /** A word that appears only in this message's subject, for subject search. */
  subjectWord: string;
  raw: string;
}

export const SENDER = "alice@example.net";

const crlf = (lines: string[]) => `${lines.join("\r\n")}\r\n`;

const base64 = (text: string) => Buffer.from(text, "utf-8").toString("base64");

const header = (
  messageId: string,
  subject: string,
  date: string,
  to: string,
  from = `Alice Sender <${SENDER}>`
) => [
  `From: ${from}`,
  `To: ${to}`,
  `Subject: ${subject}`,
  `Message-ID: <${messageId}@example.net>`,
  `Date: ${date}`,
  "MIME-Version: 1.0",
];

/** The four messages delivered before a client starts, addressed to `to`. */
export const inboundFixtures = (to: string): FixtureMessage[] => [
  {
    bodyText: "Hello from the plain message.",
    bodyWord: "avocado",
    from: SENDER,
    key: "plain",
    raw: crlf([
      ...header("plain", "Plain hello", "Mon, 14 Oct 2024 08:00:00 +0000", to),
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello from the plain message.",
      "It mentions an avocado once.",
    ]),
    subject: "Plain hello",
    subjectWord: "Plain",
  },
  {
    bodyText: "Hello HTML world",
    bodyWord: "pomegranate",
    from: SENDER,
    key: "html",
    raw: crlf([
      ...header(
        "html",
        "HTML newsletter",
        "Mon, 14 Oct 2024 08:10:00 +0000",
        to
      ),
      "Content-Type: text/html; charset=utf-8",
      "",
      "<html><body><p>Hello <b>HTML</b> world</p>",
      "<p>Today: pomegranate.</p></body></html>",
    ]),
    subject: "HTML newsletter",
    subjectWord: "newsletter",
  },
  {
    bodyText: "The quarterly report is attached.",
    bodyWord: "quarterly",
    from: SENDER,
    key: "attachment",
    raw: crlf([
      ...header(
        "attachment",
        "Report with attachment",
        "Mon, 14 Oct 2024 08:20:00 +0000",
        to
      ),
      'Content-Type: multipart/mixed; boundary="cubby-boundary"',
      "",
      "--cubby-boundary",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "The quarterly report is attached.",
      "--cubby-boundary",
      'Content-Type: text/plain; charset=utf-8; name="report.txt"',
      'Content-Disposition: attachment; filename="report.txt"',
      "Content-Transfer-Encoding: base64",
      "",
      base64("Revenue: 42\nCosts: 17\n"),
      "--cubby-boundary--",
    ]),
    subject: "Report with attachment",
    subjectWord: "Report",
  },
  {
    bodyText: "Café crème, naïve façade. 東京で会いましょう。",
    bodyWord: "façade",
    from: SENDER,
    key: "non-ascii",
    raw: crlf([
      ...header(
        "non-ascii",
        `=?UTF-8?B?${base64("Grüße aus Köln – 日本語")}?=`,
        "Mon, 14 Oct 2024 08:30:00 +0000",
        to,
        `=?UTF-8?Q?J=C3=BCrgen_M=C3=BCller?= <${SENDER}>`
      ),
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Caf=C3=A9 cr=C3=A8me, na=C3=AFve fa=C3=A7ade. =E6=9D=B1=E4=BA=AC=E3=81=A7=E4=BC=9A=",
      "=E3=81=84=E3=81=BE=E3=81=97=E3=82=87=E3=81=86=E3=80=82",
    ]),
    subject: "Grüße aus Köln – 日本語",
    subjectWord: "Grüße",
  },
];

/** The message delivered while the client runs, for the live-update check. */
export const liveFixture = (to: string): FixtureMessage => ({
  bodyText: "Delivered while the client was running.",
  bodyWord: "tangerine",
  from: SENDER,
  key: "live",
  raw: crlf([
    ...header(
      "live",
      "Live update ping",
      "Mon, 14 Oct 2024 09:00:00 +0000",
      to
    ),
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Delivered while the client was running.",
    "A tangerine for the road.",
  ]),
  subject: "Live update ping",
  subjectWord: "ping",
});
