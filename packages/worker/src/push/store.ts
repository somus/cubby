import type { Changed } from "./state";
import type { Subscription, SubscriptionStore } from "./subscriptions";

/** Bumped with every schema change; a change also forces Account re-registration. */
export const PUSH_SCHEMA_VERSION = 2;

export interface PushJob {
  id: string;
  subscriptionId: string;
  payload: string;
  attempt: number;
  due: number;
}

/** Synchronous SQLite operations keep counters and pending posts durable before sending. */
export class PushStore implements SubscriptionStore {
  private readonly storage: DurableObjectStorage;
  /** The Accounts some verified subscription asks email push of; read again after a write. */
  private emailPush: ReadonlySet<string> | null = null;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
  }

  migrate(): void {
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS push_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
      );
      const version = this.meta<number>("schemaVersion") ?? 0;
      if (version > PUSH_SCHEMA_VERSION) {
        throw new Error("Unsupported PushHub schema");
      }
      if (version < 1) {
        this.storage.sql.exec(
          "CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, value TEXT NOT NULL)"
        );
        this.storage.sql.exec(
          "CREATE TABLE push_jobs (id TEXT PRIMARY KEY, subscriptionId TEXT NOT NULL, payload TEXT NOT NULL, attempt INTEGER NOT NULL, due INTEGER NOT NULL)"
        );
      }
      if (version < 2) {
        this.storage.sql.exec(
          "CREATE INDEX IF NOT EXISTS push_jobs_subscription ON push_jobs (subscriptionId)"
        );
      }
      this.setMeta("schemaVersion", PUSH_SCHEMA_VERSION);
    });
  }

  meta<T>(key: string): T | undefined {
    const [row] = this.storage.sql
      .exec<{ value: string }>("SELECT value FROM push_meta WHERE key = ?", key)
      .toArray();
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  setMeta(key: string, value: unknown): void {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO push_meta VALUES (?, ?)",
      key,
      JSON.stringify(value)
    );
  }

  nextState(): string {
    const next = (BigInt(this.meta<string>("counter") ?? "0") + 1n).toString();
    this.setMeta("counter", next);
    return next;
  }

  list(): Subscription[] {
    return this.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM push_subscriptions ORDER BY id"
      )
      .toArray()
      .map((row) => JSON.parse(row.value) as Subscription);
  }

  get(id: string): Subscription | undefined {
    const [row] = this.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM push_subscriptions WHERE id = ?",
        id
      )
      .toArray();
    return row ? (JSON.parse(row.value) as Subscription) : undefined;
  }

  /**
   * The Accounts whose new mail some verified subscription wants as EmailPush objects, kept in
   * memory until a subscription is written, so a delivery no subscription asks for reads nothing.
   */
  emailPushAccounts(): ReadonlySet<string> {
    this.emailPush ??= new Set(
      this.list()
        .filter((sub) => sub.verified)
        .flatMap((sub) => Object.keys(sub.emailPush ?? {}))
    );
    return this.emailPush;
  }

  put(row: Subscription): void {
    this.emailPush = null;
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO push_subscriptions VALUES (?, ?)",
      row.id,
      JSON.stringify(row)
    );
  }

  delete(id: string): void {
    this.emailPush = null;
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM push_subscriptions WHERE id = ?", id);
      this.storage.sql.exec(
        "DELETE FROM push_jobs WHERE subscriptionId = ?",
        id
      );
      this.setOwed(id, {});
    });
  }

  /** States of dropped posts, owed to each subscription's next post. */
  owed(): Record<string, Changed> {
    return this.meta<Record<string, Changed>>("owed") ?? {};
  }

  /** Replaces a subscription's owed states; an empty set removes the entry. */
  setOwed(subscriptionId: string, changed: Changed): void {
    const owed = this.owed();
    if (Object.keys(changed).length > 0) {
      owed[subscriptionId] = changed;
    } else if (Object.hasOwn(owed, subscriptionId)) {
      Reflect.deleteProperty(owed, subscriptionId);
    } else {
      return;
    }
    this.setMeta("owed", owed);
  }

  jobs(): PushJob[] {
    return this.storage.sql
      .exec<PushJob & Record<string, SqlStorageValue>>(
        "SELECT * FROM push_jobs ORDER BY rowid"
      )
      .toArray();
  }

  /** A subscription's jobs in FIFO order, through the subscription index. */
  jobsFor(subscriptionId: string): PushJob[] {
    return this.storage.sql
      .exec<PushJob & Record<string, SqlStorageValue>>(
        "SELECT * FROM push_jobs WHERE subscriptionId = ? ORDER BY rowid",
        subscriptionId
      )
      .toArray();
  }

  job(id: string): PushJob | undefined {
    return this.storage.sql
      .exec<PushJob & Record<string, SqlStorageValue>>(
        "SELECT * FROM push_jobs WHERE id = ?",
        id
      )
      .toArray()[0];
  }

  /** Only the oldest job per subscription may run, including while it is in backoff. */
  heads(): PushJob[] {
    return this.storage.sql
      .exec<PushJob & Record<string, SqlStorageValue>>(
        "SELECT * FROM push_jobs WHERE rowid IN (SELECT MIN(rowid) FROM push_jobs GROUP BY subscriptionId) ORDER BY rowid"
      )
      .toArray();
  }

  putJob(job: PushJob): void {
    this.storage.sql.exec(
      "INSERT INTO push_jobs VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, attempt = excluded.attempt, due = excluded.due",
      job.id,
      job.subscriptionId,
      job.payload,
      job.attempt,
      job.due
    );
  }

  deleteJob(id: string): void {
    this.storage.sql.exec("DELETE FROM push_jobs WHERE id = ?", id);
  }
}
