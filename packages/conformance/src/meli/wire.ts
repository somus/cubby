// What meli said to the server, read back from its log. At TRACE its HTTP client (isahc) logs every
// read and write on the wire (`isahc::wire: >> ...` and `<< ...`) as an escaped byte string, one
// per line: a request body whole, a response as its status line, header lines and body chunks, the
// body as the Worker sent it (gzip). The meli run reads the JMAP calls back from there to name the
// error behind a failed check, so a different refusal cannot hide behind the same pinned failure.
import { gunzipSync } from "node:zlib";

/** A JMAP invocation: name, arguments, call id. */
type Invocation = [string, Record<string, unknown>, string];

const WIRE = /isahc::wire: (?<direction>>>|<<) (?<data>.*)$/u;
const ESCAPES: Record<string, string> = {
  "0": "\0",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** The bytes an escaped wire string stands for (`\"`, `\\`, `\r`, `\xe2`). */
const wireBytes = (text: string): Buffer =>
  Buffer.from(
    text.replaceAll(/\\(?<escape>x[\da-f]{2}|.)/giu, (_, escape: string) =>
      escape.length === 3
        ? String.fromCodePoint(Number.parseInt(escape.slice(1), 16))
        : (ESCAPES[escape] ?? escape)
    ),
    "latin1"
  );

/** An escaped wire string as UTF-8 text. */
export const unescapeWire = (text: string): string =>
  wireBytes(text).toString("utf-8");

/** A chunked body's data (RFC 9112 §7.1), without chunk sizes or trailers. */
const dechunk = (body: Buffer): Buffer => {
  const chunks: Buffer[] = [];
  let at = 0;
  for (;;) {
    const end = body.indexOf("\r\n", at);
    const size = Number.parseInt(body.subarray(at, end).toString("latin1"), 16);
    if (!(size > 0)) {
      return Buffer.concat(chunks);
    }
    chunks.push(body.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
};

/** One HTTP response's body as text: de-chunked and decompressed as its headers say. */
const responseText = (raw: Buffer): string => {
  const split = raw.indexOf("\r\n\r\n");
  const head = raw.subarray(0, split).toString("latin1").toLowerCase();
  let body = raw.subarray(split + 4);
  if (head.includes("transfer-encoding: chunked")) {
    body = dechunk(body);
  }
  return (
    head.includes("content-encoding: gzip") ? gunzipSync(body) : body
  ).toString("utf-8");
};

/** The JSON object in a body, if it holds a whole one. */
const parseJson = (text: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(
      text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)
    ) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/** Each wire line in the log: its direction and the bytes it carried. */
const wireLines = (log: string): { direction: string; bytes: Buffer }[] =>
  log.split("\n").flatMap((line) => {
    const match = WIRE.exec(line)?.groups;
    return match
      ? [
          {
            bytes: wireBytes(match.data ?? ""),
            direction: match.direction ?? "",
          },
        ]
      : [];
  });

/** The request bodies meli wrote and the responses it read, each whole, in order. */
const wireMessages = (log: string): { written: string[]; read: Buffer[] } => {
  const written: string[] = [];
  const read: Buffer[] = [];
  for (const { bytes, direction } of wireLines(log)) {
    if (direction === ">>") {
      written.push(bytes.toString("utf-8"));
    } else if (bytes.toString("latin1").startsWith("HTTP/1.")) {
      read.push(bytes);
    } else {
      // The rest of the response the last status line began.
      const last = read.pop();
      read.push(...(last ? [Buffer.concat([last, bytes])] : []));
    }
  }
  return { read, written };
};

/** The response's text, or none when it cannot be read whole (a partial or interleaved read). */
const readable = (raw: Buffer): string[] => {
  try {
    return [responseText(raw)];
  } catch {
    return [];
  }
};

/** Every JMAP invocation meli sent (`methodCalls`) and received (`methodResponses`), in order. */
export const wireInvocations = (
  log: string
): { sent: Invocation[]; received: Invocation[] } => {
  const { read, written } = wireMessages(log);
  const invocations = (texts: string[], key: string) =>
    texts.flatMap((text) => (parseJson(text)?.[key] ?? []) as Invocation[]);
  return {
    received: invocations(read.flatMap(readable), "methodResponses"),
    sent: invocations(written, "methodCalls"),
  };
};

/** A SetError as `type [properties]`. */
const describeSetError = (error: unknown): string => {
  const { properties, type } = error as {
    properties?: string[];
    type?: string;
  };
  return properties ? `${type} [${properties.join(", ")}]` : String(type);
};

const setErrors = (responses: Invocation[]): string[] =>
  responses
    .flatMap(([, args]) =>
      Object.values((args.notCreated ?? {}) as Record<string, unknown>)
    )
    .map(describeSetError);

/** The SetErrors in `notCreated` of every `method` response in the log, as `type [properties]`. */
export const notCreated = (log: string, method: string): string[] =>
  setErrors(wireInvocations(log).received.filter(([name]) => name === method));

/**
 * The SetErrors of the `method` responses received after the first `previous` response, or
 * undefined while there is no such `method` response.
 */
export const notCreatedAfter = (
  log: string,
  previous: string,
  method: string
): string[] | undefined => {
  const { received } = wireInvocations(log);
  const start = received.findIndex(([name]) => name === previous);
  const later = received
    .slice(start + 1)
    .filter(([name]) => start !== -1 && name === method);
  return later.length > 0 ? setErrors(later) : undefined;
};

/** How many `method` responses the log holds. */
export const responses = (log: string, method: string): number =>
  wireInvocations(log).received.filter(([name]) => name === method).length;

/**
 * The method-level error type answering the `method` call that creates `creationId`, if it was
 * answered with one.
 */
export const callError = (
  log: string,
  method: string,
  creationId: string
): string | undefined => {
  const { received, sent } = wireInvocations(log);
  const call = sent.findLast(
    ([name, args]) =>
      name === method &&
      Object.hasOwn((args.create ?? {}) as object, creationId)
  );
  const answer = received.findLast(
    ([name, , id]) => name === "error" && id === call?.[2]
  );
  return answer && String(answer[1].type);
};

/** The Mailbox ids of each Email with `subject` that a response in the log listed. */
export const listedMailboxes = (log: string, subject: string): string[][] =>
  wireInvocations(log)
    .received.filter(([name]) => name === "Email/get")
    .flatMap(
      ([, args]) =>
        (args.list ?? []) as {
          subject?: string;
          mailboxIds?: Record<string, boolean>;
        }[]
    )
    .filter((email) => email.subject === subject)
    .map((email) => Object.keys(email.mailboxIds ?? {}));
