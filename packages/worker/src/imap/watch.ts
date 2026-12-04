// An IMAP session's watch on its User's Push hub (ADR 0034): one hibernatable
// WebSocket to the hub's `/imap/watch`, over which the hub says which Account's Emails or Mailboxes
// moved, and which Mailboxes when it knows. A dropped watch opens again after a jittered backoff.

/** What the hub tells a watcher: an Account's moved states and, when known, the Mailboxes touched. */
export interface WatchChange {
  accountId: string;
  changed: Partial<Record<string, string>>;
  /** Absent: any Mailbox may have changed. */
  mailboxIds?: string[];
}

export interface WatchEvents {
  change: (change: WatchChange) => void;
  /** The watch dropped, or opened again: anything may have changed meanwhile. */
  resync: () => void;
  /** The hub closed the watch past `imap.maxConnections`. */
  limit: () => void;
  /** Whether a failure to open ends the session rather than waiting for the next attempt. */
  fatal: (error: unknown) => boolean;
}

/** Waits before each attempt to open the watch again, the last repeated. */
const BACKOFF_MS = [1000, 5000, 30_000, 60_000];

/** Between half and all of `ms`, so the sessions a deploy cut off do not all return at once. */
const jittered = (ms: number): number => ms * (0.5 + Math.random() / 2);

export class HubWatch {
  readonly #open: () => Promise<WebSocket | null>;
  readonly #events: WatchEvents;
  #socket: WebSocket | null = null;
  #closed = false;

  constructor(open: () => Promise<WebSocket | null>, events: WatchEvents) {
    this.#open = open;
    this.#events = events;
  }

  /** Whether the watch is open: while it is not, an IDLE polls. */
  get connected(): boolean {
    return this.#socket !== null;
  }

  /** Opens the watch, waiting the backoff between failed attempts; `again` after a drop. */
  async start(again = false): Promise<void> {
    for (let attempt = again ? 0 : -1; !this.#closed; attempt += 1) {
      if (attempt >= 0) {
        const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        // oxlint-disable-next-line no-await-in-loop -- one attempt at a time
        await scheduler.wait(jittered(wait as number));
      }
      let socket: WebSocket | null = null;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one attempt at a time
        socket = await this.#open();
      } catch (error) {
        if (this.#events.fatal(error)) {
          this.close();
          return;
        }
        // The hub did not answer: try again after the backoff.
      }
      if (socket !== null && this.#closed) {
        socket.close(1000, "Session ended");
      } else if (socket !== null) {
        this.#attach(socket);
        // Changes before the hub took the watch went unheard, the first time too: a SELECT
        // meanwhile read a state they may postdate.
        this.#events.resync();
        return;
      }
    }
  }

  #attach(socket: WebSocket): void {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      try {
        this.#events.change(JSON.parse(String(event.data)) as WatchChange);
      } catch {
        // Not a change the hub sends: ignored.
      }
    });
    const dropped = (reason: string) => {
      if (this.#socket !== socket || this.#closed) {
        return;
      }
      this.#socket = null;
      // An error need not come with a close: the hub's end is closed so it holds no watcher.
      try {
        socket.close(1011, "Watch failed");
      } catch {
        // Closed already.
      }
      if (reason === "Connection limit") {
        this.#events.limit();
        return;
      }
      this.#events.resync();
      this.start(true);
    };
    socket.addEventListener("close", (event) => dropped(event.reason));
    socket.addEventListener("error", () => dropped(""));
  }

  /** A keepalive the hub's auto-response answers without waking it. */
  ping(): void {
    try {
      this.#socket?.send("ping");
    } catch {
      // Closing: its close event reopens it.
    }
  }

  close(): void {
    this.#closed = true;
    const socket = this.#socket;
    this.#socket = null;
    try {
      socket?.close(1000, "Session ended");
    } catch {
      // Already closed.
    }
  }
}
