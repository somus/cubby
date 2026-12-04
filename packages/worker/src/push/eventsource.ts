/* oxlint-disable no-await-in-loop -- a stream writer must preserve event order */
import { filterChanged, mergeLatest } from "./state";
import type { StateFrame } from "./state";

const MAX_PING_SECONDS = 3600;
/** RFC 8620 §7.3: a server "MUST NOT have a minimum allowed value higher than 30". */
const MAX_MINIMUM_PING_SECONDS = 30;

/**
 * The EventSource ping interval for a requested `ping`: 0 turns pings off (RFC 8620 7.3); other
 * values clamp to [the server minimum, 1 hour]. The minimum comes from settings; the admin API
 * accepts 1 to 30, and a larger stored value (written before that check) counts as 30.
 */
export const pingInterval = (requested: number, minimum: number): number =>
  requested === 0
    ? 0
    : Math.min(
        MAX_PING_SECONDS,
        Math.max(requested, Math.min(minimum, MAX_MINIMUM_PING_SECONDS))
      );

/** The writer's backpressure is the only coalescing window; no batching timer. */
export class EventSourceConnection {
  readonly stream = new TransformStream<Uint8Array, Uint8Array>();
  private readonly writer = this.stream.writable.getWriter();
  private pending: StateFrame | null = null;
  /** True when `pending` holds an incremental change, not only the connect snapshot. */
  private pendingIncremental = false;
  private writing = false;
  private ended = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastState = "0";
  readonly id: string;
  readonly opened: number;
  readonly types: string[] | null;
  private readonly closeAfter: boolean;
  private readonly interval: number;
  /** Every Account the caller reaches (`reachOf`): their Roles, and their shares alone. */
  private readonly roles: () => Readonly<Record<string, unknown>>;
  private readonly onClose: () => void;
  /** The credential the stream was opened with; revalidated by the hub. */
  readonly credentialId: string | undefined;

  constructor(
    id: string,
    opened: number,
    types: string[] | null,
    closeAfter: boolean,
    interval: number,
    roles: () => Readonly<Record<string, unknown>>,
    onClose: () => void,
    credentialId?: string
  ) {
    this.credentialId = credentialId;
    this.id = id;
    this.opened = opened;
    this.types = types;
    this.closeAfter = closeAfter;
    this.interval = interval;
    this.roles = roles;
    this.onClose = onClose;
    void this.observeClose();
    this.armPing();
  }

  /**
   * Queues a frame. `snapshot` marks the connect-time full state, which does not count for
   * `closeafter=state`: the stream closes after the first incremental StateChange (RFC 8620 7.3).
   */
  send(frame: StateFrame, snapshot = false): void {
    if (this.ended) {
      return;
    }
    const changed = filterChanged(frame.changed, this.roles(), this.types);
    if (Object.keys(changed).length === 0) {
      return;
    }
    this.pending = {
      ...frame,
      changed: mergeLatest(this.pending?.changed ?? {}, changed),
    };
    this.pendingIncremental ||= !snapshot;
    void this.drain();
  }

  dropAccount(id: string): void {
    if (this.pending) {
      Reflect.deleteProperty(this.pending.changed, id);
    }
  }

  /**
   * Ends the stream: cleanly when no write is in flight, so the client sees the response end and
   * reconnects. A write waiting on backpressure cannot be retracted and would hold a close until
   * the client reads, so the stream is aborted instead, which the client sees as an error.
   */
  close(): void {
    const { writing } = this;
    this.finish();
    void (writing ? this.abort() : this.end());
  }

  private async end(): Promise<void> {
    try {
      await this.writer.close();
    } catch {
      /* The reader may already have cancelled the stream. */
    }
  }

  private async abort(): Promise<void> {
    try {
      await this.writer.abort();
    } catch {
      /* The reader may already have cancelled the stream. */
    }
  }

  private async observeClose(): Promise<void> {
    try {
      await this.writer.closed;
    } catch {
      /* Cancellation closes the connection just like a completed stream. */
    } finally {
      this.finish();
    }
  }

  private finish(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.pending = null;
    clearTimeout(this.timer);
    this.onClose();
  }

  private armPing(): void {
    clearTimeout(this.timer);
    if (!this.ended && this.interval > 0) {
      this.timer = setTimeout(() => {
        void this.ping();
      }, this.interval * 1000);
    }
  }

  private async ping(): Promise<void> {
    if (this.ended || this.writing) {
      return;
    }
    this.writing = true;
    try {
      await this.writer.write(
        new TextEncoder().encode(
          `event: ping\ndata: ${JSON.stringify({ interval: this.interval, pushState: this.lastState })}\n\n`
        )
      );
    } catch {
      this.close();
    } finally {
      this.writing = false;
      this.armPing();
      void this.drain();
    }
  }

  private async drain(): Promise<void> {
    if (this.writing || this.ended) {
      return;
    }
    this.writing = true;
    try {
      while (this.pending && !this.ended) {
        const frame = this.pending;
        const incremental = this.pendingIncremental;
        this.pending = null;
        this.pendingIncremental = false;
        frame.changed = filterChanged(frame.changed, this.roles(), this.types);
        if (Object.keys(frame.changed).length === 0) {
          continue;
        }
        // Awaiting the write prevents an unbounded response buffer for slow readers.
        // oxlint-disable-next-line no-await-in-loop
        await this.writer.write(
          new TextEncoder().encode(
            `event: state\nid: ${frame.pushState}\ndata: ${JSON.stringify(frame)}\n\n`
          )
        );
        this.lastState = frame.pushState;
        this.armPing();
        if (this.closeAfter && incremental) {
          this.finish();
          await this.writer.close();
        }
      }
    } catch {
      this.close();
    } finally {
      this.writing = false;
    }
  }
}
