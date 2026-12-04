// What the IMAP and SMTP sessions share around their own state machines: reading with a deadline,
// closing the connection, and the fault fields of a log line (the Account's JMAP faults log them too).
import type { MailTransport } from "./transport";

/** An address, or a URL (which may carry a capability token), in an error's message. */
const PRIVATE_IN_MESSAGE = /\S+@\S+|\b[a-z][\d+.a-z-]*:\/\/\S+/giu;

/**
 * A fault's log fields: the error's name and at most 200 characters of its message, with any
 * address or URL in it redacted.
 */
export const faultOf = (error: unknown): { error: string; message: string } => {
  const fault = error instanceof Error ? error : new Error(String(error));
  return {
    error: fault.name,
    message: fault.message
      .replaceAll(PRIVATE_IN_MESSAGE, "[redacted]")
      .slice(0, 200),
  };
};

/** The next chunk of a connection, or `"timeout"` once `ms` pass first. */
export const readWithin = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number
): Promise<ReadableStreamReadResult<Uint8Array> | "timeout"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- settled by the timer
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** Closes a session's writer, then its connection; the peer may have closed either first. */
export const closeConnection = async (
  writer: WritableStreamDefaultWriter<Uint8Array>,
  transport: MailTransport
): Promise<void> => {
  await writer.close().catch(() => {
    // Already closed by the peer.
  });
  await transport.close().catch(() => {
    // Already closed by the peer.
  });
};

/** Answers a connection no session takes with one line, and closes it. */
export const refuseConnection = async (
  transport: MailTransport,
  line: Uint8Array
): Promise<void> => {
  const writer = transport.writable.getWriter();
  await writer.write(line).catch(() => {
    // The peer left first.
  });
  await closeConnection(writer, transport);
};
