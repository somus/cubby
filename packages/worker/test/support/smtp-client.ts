// A scripted SMTP client for transcript tests: it writes lines and reads one reply at a time, a
// multi-line reply joined with "\n", over the same streams the IMAP client takes.
import { expect } from "vitest";

import { ImapClient } from "./imap-client";

export class SmtpClient {
  readonly #lines: ImapClient;

  constructor(
    readable: ReadableStream<Uint8Array>,
    writable: WritableStream<Uint8Array>
  ) {
    this.#lines = new ImapClient(readable, writable);
  }

  /** Sends raw bytes, unawaited. */
  write(text: string | Uint8Array): void {
    this.#lines.write(text);
  }

  /** The next reply, its lines joined with "\n"; null when the server closed first. */
  async reply(): Promise<string | null> {
    const lines: string[] = [];
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a reply's lines in order
      const line = await this.#lines.line();
      if (line === null) {
        return lines.length > 0 ? lines.join("\n") : null;
      }
      lines.push(line);
      if (line[3] !== "-") {
        return lines.join("\n");
      }
    }
  }

  /** Sends one command line and reads its reply. */
  send(line: string): Promise<string | null> {
    this.write(`${line}\r\n`);
    return this.reply();
  }

  close(): Promise<void> {
    return this.#lines.close();
  }
}

/** AUTH PLAIN's initial response for a username and password (RFC 4616). */
export const plain = (username: string, password: string, authzid = "") =>
  btoa(`${authzid}\0${username}\0${password}`);

/** A message's text: header lines joined with CRLF, a blank line, the body. */
export const message = (header: string, body = "Hello.\r\n") =>
  `${header.replaceAll("\n", "\r\n")}\r\n\r\n${body}`;

/** Sends DATA, the message and its end; the reply to the end of data. */
export const data = async (client: SmtpClient, text: string) => {
  expect(await client.send("DATA")).toBe("354 End data with <CR><LF>.<CR><LF>");
  client.write(`${text}.\r\n`);
  return client.reply();
};
