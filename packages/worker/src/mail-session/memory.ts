// The bytes this isolate's mail sessions hold: IMAP's MSN maps and SMTP's buffered DATA share one
// count (ADR 0036), since an isolate's 128 MB is shared by every connection it runs.
// Each protocol checks the count against its own budget: IMAP's maps 32 MiB, SMTP's DATA 24 MiB.

let held = 0;

/** Whether this isolate can hold `bytes` more within `budget`. */
export const memoryFits = (bytes: number, budget: number): boolean =>
  held + bytes <= budget;

/** Records `bytes` taken, or released when negative. */
export const holdMemory = (bytes: number): void => {
  held += bytes;
};

/** Test only: the bytes the isolate's sessions hold now. */
export const heldMemory = (): number => held;

/** SMTP's budget for buffered DATA, counted with IMAP's maps (ADR 0036). */
export const SMTP_DATA_BYTES = 24 * 1024 * 1024;
/** Messages buffered at once in an isolate. */
const DATA_SLOTS = 4;
/** Of those, one User's: so one User cannot take every slot. */
const USER_SLOTS = 2;
let slots = 0;
const userSlots = new Map<string, number>();

/**
 * One message's buffered bytes: a slot of `DATA_SLOTS` and the bytes reserved for it, which grow
 * as its chunks arrive and while it is assembled.
 */
export class DataBuffer {
  #bytes = 0;
  readonly #budget: number;
  readonly #user: string;

  private constructor(budget: number, user: string) {
    this.#budget = budget;
    this.#user = user;
  }

  /** A buffer of `user`'s with `bytes` reserved; null when no slot or room is free. */
  static open(bytes: number, budget: number, user: string): DataBuffer | null {
    const used = userSlots.get(user) ?? 0;
    if (
      slots >= DATA_SLOTS ||
      used >= USER_SLOTS ||
      !memoryFits(bytes, budget)
    ) {
      return null;
    }
    slots += 1;
    userSlots.set(user, used + 1);
    const buffer = new DataBuffer(budget, user);
    buffer.grow(bytes);
    return buffer;
  }

  /** Reserves up to `bytes` in all; false, reserving nothing more, when they do not fit. */
  grow(bytes: number): boolean {
    const more = bytes - this.#bytes;
    if (more <= 0) {
      return true;
    }
    if (!memoryFits(more, this.#budget)) {
      return false;
    }
    holdMemory(more);
    this.#bytes = bytes;
    return true;
  }

  /** Gives back the bytes but keeps the slot: the message is refused, and its rest is read unkept. */
  drop(): void {
    holdMemory(-this.#bytes);
    this.#bytes = 0;
  }

  release(): void {
    this.drop();
    slots -= 1;
    const used = (userSlots.get(this.#user) ?? 1) - 1;
    if (used > 0) {
      userSlots.set(this.#user, used);
    } else {
      userSlots.delete(this.#user);
    }
  }
}
