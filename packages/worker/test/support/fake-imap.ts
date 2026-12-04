// A minimal IMAP server over plain TCP for imapflow in Node tests: LOGIN, LIST, EXAMINE, UID SEARCH
// and UID FETCH of one INBOX, whole or by partial range (`BODY.PEEK[]<start.length>`). A message can
// understate or overstate its RFC822.SIZE and send a body literal of any announced size, as a broken
// or hostile server would; its partial FETCHes can ignore the range, come late or for another range,
// find it expunged, or stall. The server can also answer SEARCH with one enormous line, refuse it or
// hang up halfway through it, refuse the login with its own words, or never answer LOGOUT.
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

export interface FakeMessage {
  uid: number;
  raw: Buffer;
  /** RFC822.SIZE as reported; the raw length when absent. */
  size?: number;
  /** A literal of this many bytes is announced for BODY[], and junk is streamed after it. */
  announce?: number;
  /** Partial FETCHes are answered with the whole message, as by a server that ignores the range. */
  whole?: boolean;
  /**
   * Zero-based partial FETCHes whose data comes after their tagged OK, ahead of the next command's
   * answer, as Apache James sometimes sends it.
   */
  late?: number[];
  /** Zero-based partial FETCHes answered with the data of the range before theirs. */
  stale?: number[];
  /** Zero-based partial FETCHes answered with half their range, as if the message ended there. */
  short?: number[];
  /** Partial FETCHes after this many find the message expunged. */
  goneAfter?: number;
  /** Partial FETCHes after this many are never answered. */
  stallAfter?: number;
}

export interface FakeOptions {
  /** A folder of this many small messages, UIDs 1 to `count`, made as they are asked for. */
  count?: number;
  /** SEARCH is answered with one line of this many bytes, whatever was asked. */
  searchLine?: number;
  /** SEARCH is answered with this many individually bounded lines of this size. */
  searchResponses?: { count: number; lineBytes: number };
  /** SEARCH is refused with `NO`, or the connection is dropped halfway through its answer. */
  searchFails?: "refuse" | "drop";
  /** The greeting is one unterminated line of this many bytes. */
  greetingBytes?: number;
  /** The greeting is split by this many one-byte literals. */
  greetingLiterals?: number;
  /** Bytes in each greeting literal; one when absent. */
  greetingLiteralSize?: 0 | 1;
  /** LOGIN and AUTHENTICATE are never answered. */
  ignoreLogin?: boolean;
  /** LOGIN and AUTHENTICATE are refused with `NO` and this text. */
  refuseLogin?: string;
  /** The `NO` refusing LOGIN and AUTHENTICATE comes without a tag. */
  untaggedRefusal?: boolean;
  /** LOGOUT is never answered. */
  ignoreLogout?: boolean;
  /**
   * A body FETCH answers one message every this many milliseconds, as a distant server's arrive:
   * the rest of a set can still be on its way when the client sends its next command.
   */
  bodyPause?: number;
}

export interface FakeImap {
  port: number;
  connections: () => number;
  waitForNoConnections: () => Promise<void>;
  /** Bytes of junk written after an oversized announcement or line, across connections. */
  junkWritten: () => number;
  logins: () => number;
  /** Every command line received, without its tag, across connections. */
  commands: () => string[];
  /** Every `UID SEARCH` range asked for. */
  searches: () => string[];
  /** Every partial FETCH asked for, as `uid:start.length`. */
  partials: () => string[];
  /** The longest SEARCH line sent, in bytes. */
  longestSearch: () => number;
  /** Message bytes sent in answer to body FETCHes, whole or partial, across connections. */
  bodyBytes: () => number;
  close: () => Promise<void>;
}

const CHUNK = Buffer.alloc(1024 * 1024, 49);

/**
 * The ENVELOPE, with the Date, Subject and Message-ID of the message's header; without one, NIL, or
 * a made-up Subject and Message-ID.
 */
const envelope = ({ uid, raw }: FakeMessage) => {
  const head = raw.subarray(0, 4096).toString("latin1");
  const field = (name: string, fallback: string) => {
    const value = new RegExp(`^${name}: (?<value>[^\\r\\n]*)`, "imu").exec(head)
      ?.groups?.value;
    return value === undefined ? fallback : `"${value}"`;
  };
  return `(${field("Date", "NIL")} ${field("Subject", `"Message ${uid}"`)} NIL NIL NIL NIL NIL NIL NIL ${field("Message-ID", `"<m${uid}@fake.test>"`)})`;
};

const small = (uid: number): FakeMessage => ({
  raw: Buffer.from(
    `From: a@fake.test\r\nSubject: Message ${uid}\r\nMessage-ID: <m${uid}@fake.test>\r\n\r\nBody ${uid}\r\n`
  ),
  uid,
});

interface State {
  messages: Map<number, FakeMessage>;
  options: FakeOptions;
  counter: {
    bodyBytes: number;
    commands: string[];
    junk: number;
    logins: number;
    searches: string[];
    longestSearch: number;
    partials: string[];
  };
  /** Data a late answer sends ahead of the next command's answer. */
  late: (string | Buffer)[] | null;
}

const messageOf = (state: State, uid: number): FakeMessage | undefined =>
  state.messages.get(uid) ??
  (uid >= 1 && uid <= (state.options.count ?? 0) ? small(uid) : undefined);

const uidNext = (state: State): number =>
  Math.max(state.options.count ?? 0, ...state.messages.keys()) + 1;

/** Writes junk in chunks, up to `limit` bytes, until the client hangs up. */
const flood = (socket: Socket, state: State, limit: number): void => {
  const pump = () => {
    while (!socket.destroyed && state.counter.junk < limit) {
      state.counter.junk += CHUNK.length;
      if (!socket.write(CHUNK)) {
        socket.once("drain", pump);
        return;
      }
    }
  };
  pump();
};

/**
 * One partial FETCH answer's untagged data, in pieces written one by one: a view of the message,
 * never a copy, so the server's memory stays out of a heap test's samples.
 */
const partialData = (
  uid: number,
  raw: Buffer,
  start: number,
  length: number
): (string | Buffer)[] => {
  const bytes = raw.subarray(start, start + length);
  return [
    `* ${uid} FETCH (UID ${uid} BODY[]<${start}> {${bytes.length}}\r\n`,
    bytes,
    ")\r\n",
  ];
};

/** The data a partial FETCH is answered with: the range asked, or another as the message has it. */
const answerData = (
  message: FakeMessage,
  asked: number,
  { start, length }: { start: number; length: number }
): (string | Buffer)[] => {
  const { uid, raw } = message;
  if (message.whole) {
    return [
      `* ${uid} FETCH (UID ${uid} BODY[] {${raw.length}}\r\n`,
      raw,
      ")\r\n",
    ];
  }
  if (message.short?.includes(asked)) {
    return partialData(uid, raw, start, Math.floor(length / 2));
  }
  if (message.stale?.includes(asked)) {
    return partialData(uid, raw, Math.max(0, start - length), length);
  }
  return partialData(uid, raw, start, length);
};

/** The message bytes among an answer's pieces, without its protocol text. */
const messageBytes = (data: readonly (string | Buffer)[]): number =>
  data.reduce(
    (sum, piece) => sum + (typeof piece === "string" ? 0 : piece.length),
    0
  );

/** `UID FETCH <uid> (UID BODY.PEEK[]<start.length>)`, as the message's misbehaviour has it. */
const partialReply = (
  socket: Socket,
  tag: string,
  message: FakeMessage,
  range: { start: number; length: number },
  state: State
): void => {
  const { uid } = message;
  const { start, length } = range;
  const asked = state.counter.partials.filter((entry) =>
    entry.startsWith(`${uid}:`)
  ).length;
  state.counter.partials.push(`${uid}:${start}.${length}`);
  if (message.stallAfter !== undefined && asked >= message.stallAfter) {
    return;
  }
  if (message.goneAfter !== undefined && asked >= message.goneAfter) {
    socket.write(`${tag} OK FETCH completed\r\n`);
    return;
  }
  if (message.announce !== undefined) {
    socket.write(
      `* ${uid} FETCH (UID ${uid} BODY[]<${start}> {${message.announce}}\r\n`
    );
    flood(socket, state, 64 * 1024 * 1024);
    return;
  }
  const data = answerData(message, asked, range);
  state.counter.bodyBytes += messageBytes(data);
  if (message.late?.includes(asked)) {
    state.late = data;
  } else {
    for (const piece of data) {
      socket.write(piece);
    }
  }
  socket.write(`${tag} OK FETCH completed\r\n`);
};

/** A body FETCH answered one message every `pause` milliseconds (`bodyPause`). */
const pacedBodies = (
  socket: Socket,
  tag: string,
  command: string,
  state: State,
  pause: number
): void => {
  const set = /UID FETCH (?<set>[\d,]+)/iu.exec(command)?.groups?.set ?? "";
  const uids = set.split(",").map(Number);
  const next = (at: number) => {
    const message = messageOf(state, uids[at] ?? 0);
    if (!message || socket.destroyed) {
      socket.write(`${tag} OK FETCH completed\r\n`);
      return;
    }
    const { uid, raw } = message;
    state.counter.bodyBytes += raw.length;
    socket.write(`* ${uid} FETCH (UID ${uid} BODY[] {${raw.length}}\r\n`);
    socket.write(raw);
    socket.write(")\r\n");
    setTimeout(() => next(at + 1), pause);
  };
  next(0);
};

const fetchReply = (
  socket: Socket,
  tag: string,
  command: string,
  state: State
): void => {
  const set = /UID FETCH (?<set>[\d,:]+)/iu.exec(command)?.groups?.set ?? "";
  const body = /BODY\.PEEK\[\]/iu.test(command);
  for (const uid of set.split(",").map(Number)) {
    const message = messageOf(state, uid);
    if (!message) {
      continue;
    }
    if (!body) {
      socket.write(
        `* ${uid} FETCH (UID ${uid} FLAGS () INTERNALDATE "01-Jan-2024 10:00:00 +0000" RFC822.SIZE ${message.size ?? message.raw.length} ENVELOPE ${envelope(message)})\r\n`
      );
    } else if (message.announce === undefined) {
      socket.write(
        `* ${uid} FETCH (UID ${uid} BODY[] {${message.raw.length}}\r\n`
      );
      state.counter.bodyBytes += message.raw.length;
      socket.write(message.raw);
      socket.write(")\r\n");
    } else {
      socket.write(
        `* ${uid} FETCH (UID ${uid} BODY[] {${message.announce}}\r\n`
      );
      flood(socket, state, 64 * 1024 * 1024);
      return;
    }
  }
  socket.write(`${tag} OK FETCH completed\r\n`);
};

/** The dense message-sequence window and UID floor of a SEARCH, recorded as asked. */
const rangeOf = (
  command: string,
  state: State
): { low: number; high: number; uidLow: number } => {
  const {
    low = "1",
    high = "0",
    uidLow = "1",
  } = /^UID SEARCH (?<low>\d+):(?<high>\d+) UID (?<uidLow>\d+):\*/iu.exec(
    command
  )?.groups ?? {};
  state.counter.searches.push(`${low}:${high}`);
  return {
    high: Number(high),
    low: Number(low),
    uidLow: Number(uidLow),
  };
};

/** UIDs in one dense sequence window, including generated messages in large-folder tests. */
const searchedUids = (
  state: State,
  low: number,
  high: number,
  uidLow: number
): number[] => {
  const count = state.options.count ?? 0;
  if (state.messages.size === 0) {
    return Array.from(
      { length: Math.max(0, Math.min(high, count) - low + 1) },
      (_, at) => low + at
    ).filter((uid) => uid >= uidLow);
  }
  return [
    ...new Set([
      ...state.messages.keys(),
      ...Array.from({ length: count }, (_, at) => at + 1),
    ]),
  ]
    .toSorted((a, b) => a - b)
    .slice(low - 1, high)
    .filter((uid) => uid >= uidLow);
};

/** `UID SEARCH UID a:b`, a failure as `searchFails` has it, or one enormous line of `1`s when `searchLine` is set. */
const searchReply = (
  socket: Socket,
  tag: string,
  command: string,
  state: State
): void => {
  const { low, high, uidLow } = rangeOf(command, state);
  if (state.options.searchFails === "refuse") {
    socket.write(`${tag} NO [SERVERBUG] search failed\r\n`);
    return;
  }
  if (state.options.searchFails === "drop") {
    socket.end("* SEARCH 1 2");
    return;
  }
  if (state.options.searchLine !== undefined) {
    state.counter.longestSearch = state.options.searchLine;
    socket.write("* SEARCH 1");
    flood(socket, state, state.options.searchLine);
    return;
  }
  if (state.options.searchResponses !== undefined) {
    const { count, lineBytes } = state.options.searchResponses;
    state.counter.longestSearch = lineBytes;
    const line = `* SEARCH ${"1 ".repeat(Math.ceil(lineBytes / 2))}`.slice(
      0,
      lineBytes - 2
    );
    for (let at = 0; at < count; at += 1) {
      socket.write(`${line}\r\n`);
    }
    socket.write(`${tag} OK done\r\n`);
    return;
  }
  const found = searchedUids(state, low, high, uidLow);
  const line = `* SEARCH ${found.join(" ")}\r\n`;
  state.counter.longestSearch = Math.max(
    state.counter.longestSearch,
    line.length
  );
  socket.write(`${line}${tag} OK done\r\n`);
};

/** The message and range of a partial FETCH, or null for any other command. */
const partialOf = (
  command: string,
  state: State
): {
  message: FakeMessage;
  range: { start: number; length: number };
} | null => {
  const {
    uid = "",
    start = "",
    length = "",
  } = /UID FETCH (?<uid>\d+) .*BODY\.PEEK\[\]<(?<start>\d+)\.(?<length>\d+)>/iu.exec(
    command
  )?.groups ?? {};
  const message = messageOf(state, Number(uid));
  return uid && message
    ? { message, range: { length: Number(length), start: Number(start) } }
    : null;
};

interface Command {
  socket: Socket;
  tag: string;
  command: string;
  state: State;
}

const login = ({ socket, tag, state }: Command): void => {
  state.counter.logins += 1;
  if (state.options.ignoreLogin) {
    return;
  }
  socket.write(
    state.options.refuseLogin === undefined
      ? `${tag} OK [CAPABILITY IMAP4rev1] logged in\r\n`
      : `${state.options.untaggedRefusal ? "" : `${tag} `}NO ${state.options.refuseLogin}\r\n`
  );
};

const HANDLERS: Readonly<Record<string, (command: Command) => void>> = {
  AUTHENTICATE: login,
  CAPABILITY: ({ socket, tag }) => {
    socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
  },
  EXAMINE: ({ socket, tag, state }) => {
    socket.write(
      `* ${uidNext(state) - 1} EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${uidNext(state)}] ok\r\n${tag} OK [READ-ONLY] done\r\n`
    );
  },
  LIST: ({ socket, tag }) => {
    socket.write(`* LIST (\\HasNoChildren) "/" INBOX\r\n${tag} OK done\r\n`);
  },
  LOGIN: login,
  LOGOUT: ({ socket, tag, state }) => {
    if (!state.options.ignoreLogout) {
      socket.end(`* BYE\r\n${tag} OK bye\r\n`);
    }
  },
  UID: (command) => {
    const partial = partialOf(command.command, command.state);
    const pause = command.state.options.bodyPause;
    if (/SEARCH/iu.test(command.command)) {
      searchReply(command.socket, command.tag, command.command, command.state);
    } else if (
      pause !== undefined &&
      /BODY\.PEEK\[\]\)/iu.test(command.command)
    ) {
      pacedBodies(
        command.socket,
        command.tag,
        command.command,
        command.state,
        pause
      );
    } else if (partial) {
      partialReply(
        command.socket,
        command.tag,
        partial.message,
        partial.range,
        command.state
      );
    } else {
      fetchReply(command.socket, command.tag, command.command, command.state);
    }
  },
};

const reply = (socket: Socket, line: string, state: State): void => {
  for (const piece of state.late ?? []) {
    socket.write(piece);
  }
  state.late = null;
  const [tag = "*", ...rest] = line.split(" ");
  state.counter.commands.push(rest.join(" "));
  const handler = HANDLERS[(rest[0] ?? "").toUpperCase()];
  if (handler) {
    handler({ command: rest.join(" "), socket, state, tag });
  } else {
    socket.write(`${tag} OK done\r\n`);
  }
};

export const startFakeImap = async (
  list: readonly FakeMessage[],
  options: FakeOptions = {}
): Promise<FakeImap> => {
  const state: State = {
    counter: {
      bodyBytes: 0,
      commands: [],
      junk: 0,
      logins: 0,
      longestSearch: 0,
      partials: [],
      searches: [],
    },
    late: null,
    messages: new Map(list.map((message) => [message.uid, message])),
    options,
  };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => null);
    let buffered = "";
    if (typeof options.greetingLiterals === "number") {
      socket.write("* OK (");
      const literal = options.greetingLiteralSize ?? 1;
      for (let at = 0; at < options.greetingLiterals; at += 1) {
        socket.write(`x {${literal}}\r\n${literal === 0 ? "" : "y"}`);
      }
      socket.write(")\r\n");
    } else if (typeof options.greetingBytes === "number") {
      socket.write(`* OK ${"x".repeat(options.greetingBytes)}\r\n`);
    } else {
      socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] fake ready\r\n");
    }
    socket.on("data", (data) => {
      buffered += data.toString("latin1");
      let end = buffered.indexOf("\r\n");
      while (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        reply(socket, line, state);
        end = buffered.indexOf("\r\n");
      }
    });
  });
  // oxlint-disable-next-line promise/avoid-new -- node:net reports listening by callback
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    bodyBytes: () => state.counter.bodyBytes,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      // oxlint-disable-next-line promise/avoid-new -- node:net reports closing by callback
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
    commands: () => state.counter.commands,
    connections: () => sockets.size,
    junkWritten: () => state.counter.junk,
    logins: () => state.counter.logins,
    longestSearch: () => state.counter.longestSearch,
    partials: () => state.counter.partials,
    port: typeof address === "object" && address ? address.port : 0,
    searches: () => state.counter.searches,
    waitForNoConnections: () =>
      // oxlint-disable-next-line promise/avoid-new -- socket close events settle it
      new Promise<void>((resolve) => {
        const check = () => {
          if (sockets.size === 0) {
            resolve();
          }
        };
        check();
        for (const socket of sockets) {
          socket.once("close", check);
        }
      }),
  };
};
