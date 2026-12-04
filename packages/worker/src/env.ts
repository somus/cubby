/** Bindings and secrets of the Cubby Worker. */
export interface Env {
  DIRECTORY: DurableObjectNamespace;
  ACCOUNT: DurableObjectNamespace;
  PUSH_HUB: DurableObjectNamespace;
  MAIL: R2Bucket;
  /**
   * Optional blob replica. The blob delete copies a content object here before deleting it from
   * `MAIL` (ADR 0041), and the bucket's lifecycle rule expires it; retention sweeps and erasure
   * delete from it too.
   */
  MAIL_REPLICA?: R2Bucket;
  DELIVERY_RETRY: Queue;
  /** Pull Imports to run, one turn a message, by this Worker's consumer (ADR 0051). */
  IMPORT_QUEUE: Queue;
  SEND: SendEmail;
  METRICS: AnalyticsEngineDataset;
  AUTH_LIMIT: RateLimit;
  /** Import creates per User (`src/account/import/runner.ts`); absent, only the per-Account cap holds. */
  IMPORT_LIMIT?: RateLimit;
  /**
   * IMAP and SMTP login failures per client IP (`src/mail-session/login.ts`), above `AUTH_LIMIT`'s
   * per-(IP, username) threshold so many Users behind one fetcher's address do not throttle each
   * other; absent, only the per-username key holds.
   */
  IMAP_IP_LIMIT?: RateLimit;
  ENVIRONMENT: "dev" | "staging" | "production";
  /**
   * `own-domains` turns on the outbound sandbox (`src/outbound/sandbox.ts`): every recipient outside
   * the Directory's Domains is refused before any send. Set for staging; unset in production.
   */
  OUTBOUND_RECIPIENT_SCOPE?: string;
  /**
   * The Directory's location hint (`wnam`, `weur`, `apac` and the rest), passed by every call that
   * may create the Directory's object (`directoryStub` in `src/http/rpc.ts`). Set in the
   * environment's overlay before the first deploy; unset, the first call places it near its colo.
   */
  DIRECTORY_LOCATION_HINT?: string;
  /**
   * The live Directory object's name (`directoryName` in `src/http/rpc.ts`), `directory` when unset
   * or empty; only that object runs the Directory's jobs. A switch to a replayed target is a deploy
   * that sets it to the target's name, then `POST /admin/directory/activate`
   * (docs/ops/directory-switch.md). Not set in an environment's overlay until such a switch.
   */
  DIRECTORY_NAME?: string;
  /**
   * Test only: `1` lets the pull import connect to a private host, such as the Dovecot fixture on
   * 127.0.0.1, and only while `ENVIRONMENT` is `dev` (`src/account/import/host.ts`). Never set in
   * `wrangler.jsonc`.
   */
  IMPORT_ALLOW_PRIVATE_HOSTS?: string;
  /**
   * Test only: the most groups a pull-import slice commits, honoured only while `ENVIRONMENT` is
   * `dev` (`src/account/import/runner.ts`), so the Dovecot test can make an Import take several
   * slices.
   */
  IMPORT_SLICE_GROUPS?: string;
  /**
   * Test only: rows per page and pages per alarm of a move's copy, honoured only while
   * `ENVIRONMENT` is `dev` (`src/account/account-do.ts`), so a test can cut a copy into slices.
   */
  MOVE_PAGE_ROWS?: string;
  MOVE_SLICE_PAGES?: string;
  /**
   * Test only: plaintext bytes per backup frame, honoured only while `ENVIRONMENT` is `dev`, so a
   * test's small dump has several frames and a restore's replay several groups.
   */
  BACKUP_FRAME_BYTES?: string;
  /**
   * Test only: `1` stands a fake in for Durable Object point-in-time recovery, which local workerd
   * does not implement, honoured only while `ENVIRONMENT` is `dev` (`src/backup/bookmarks.ts`).
   */
  PITR_FAKE?: string;
  /**
   * Test only: the subrequest cap an IMAP session's meter renews before, in place of
   * `limits.subrequests`, honoured only while `ENVIRONMENT` is `dev` (`src/imap/transport.ts`).
   */
  IMAP_SUBREQUEST_LIMIT?: string;
  /**
   * `1` says Spectrum Enterprise applications on 993 and 465 end TLS at Cloudflare's edge and send
   * connections to `connect()` (ADR 0064, docs/ops/spectrum.md). Unset, `connect()` takes only
   * service-binding connections, and the Directory's alert job probes `mail.host`, which a Worker
   * cannot do through Spectrum.
   */
  SPECTRUM_EDGE_TLS?: string;
  /** `version_metadata` binding: the running Worker version, for `/admin/worker-versions`. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  // Secrets
  BOOTSTRAP_TOKEN?: string;
  /**
   * The secret an IMAP or SMTP preamble carries (`src/mail-session/preamble.ts`): the WebSocket
   * bridge, or any Worker forwarding a connection over a service binding, sends it to assert the
   * client's TLS and address. Unset, `connect()` takes no binding connection (docs/ops/imap.md).
   */
  IMAP_PREAMBLE_SECRET?: string;
  INTERNAL_MARKER: string;
  CLOUDFLARE_API_TOKEN?: string;
  BACKUP_KEY: string;
  DQS_KEY?: string;
  ALERT_WEBHOOK_URL?: string;
  /**
   * While the outbound sandbox is on, exact addresses (comma separated) Directory alert mail may go
   * to besides the Directory's Domains (`alertAllowlist` in `src/outbound/sandbox.ts`). A secret, so
   * the address stays out of the repository.
   */
  OUTBOUND_ALERT_RECIPIENTS?: string;
  /**
   * While the outbound sandbox is on, exact addresses (comma separated) any send may go to besides
   * the Directory's Domains (`testAllowlist` in `src/outbound/sandbox.ts`), for live interop tests
   * from staging. A secret, so the addresses stay out of the repository.
   */
  OUTBOUND_TEST_RECIPIENTS?: string;
}
