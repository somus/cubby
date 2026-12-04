// The schema versions embedded in this build, one per Durable Object class. Each class runs two
// independent, forward-only migration lists: its package's and the Worker's own `do_` tables. Both
// only grow, so their sum changes exactly when either list gains a migration, which is all the
// rollback gate compares.
import { LATEST_SCHEMA_VERSION as DIRECTORY_PACKAGE_VERSION } from "@cubby/directory";
import { LATEST_SCHEMA_VERSION as ACCOUNT_STORE_VERSION } from "@cubby/store";

import { ACCOUNT_DO_SCHEMA_VERSION } from "./account/persistence";
import { WORKER_SCHEMA_VERSION as DIRECTORY_WORKER_VERSION } from "./directory/worker-schema";
import { PUSH_SCHEMA_VERSION } from "./push/store";

export interface SchemaVersions {
  Directory: number;
  Account: number;
  PushHub: number;
}

export const SCHEMA_VERSIONS: Readonly<SchemaVersions> = Object.freeze({
  Account: ACCOUNT_STORE_VERSION + ACCOUNT_DO_SCHEMA_VERSION,
  Directory: DIRECTORY_PACKAGE_VERSION + DIRECTORY_WORKER_VERSION,
  PushHub: PUSH_SCHEMA_VERSION,
});
