// `cubby identity list` and `identity create`: an Account's sending Identities over JMAP, as the
// profile's credential, so a new Agent can send without a raw Identity/set.
import { Result } from "@cubby/result";
import { z } from "zod";

import type { CliProblem, Profile } from "./client";
import {
  CORE,
  createdBy,
  jmapClient,
  listOf,
  MAIL,
  SUBMISSION,
} from "./jmap-client";
import type { JmapRuntime } from "./jmap-client";

const USING = [CORE, SUBMISSION];

const sessionSchema = z.object({
  primaryAccounts: z.record(z.string(), z.string()).optional(),
  username: z.string().optional(),
});

const identitySchema = z
  .object({ email: z.string(), id: z.string(), name: z.string().optional() })
  .loose();

/**
 * The Account to act on, `given` or the Session's primary mail Account, and the address an
 * Identity there defaults to: the credential's own (the Session's username) on that primary
 * Account, none elsewhere.
 */
const target = async (
  client: ReturnType<typeof jmapClient>,
  given: string | undefined
): Promise<
  Result<{ accountId: string; email: string | undefined }, CliProblem>
> => {
  const body = await client.sessionDocument();
  if (body.isErr()) {
    return body;
  }
  const parsed = sessionSchema.safeParse(body.value);
  const primary = parsed.data?.primaryAccounts?.[MAIL];
  const accountId = given ?? primary;
  if (accountId === undefined) {
    return Result.err({
      code: "invalidArguments",
      message: "The Session names no primary mail Account; pass --account-id",
      status: 400,
    });
  }
  return Result.ok({
    accountId,
    email: accountId === primary ? parsed.data?.username : undefined,
  });
};

/** Every Identity of the Account (`accountId`, else the Session's primary mail Account). */
export const listIdentities = async (
  profile: Profile,
  accountId: string | undefined,
  runtime: JmapRuntime
): Promise<Result<unknown, CliProblem>> => {
  const client = jmapClient(profile, runtime);
  const account = await target(client, accountId);
  if (account.isErr()) {
    return account;
  }
  const sent = await client.api(
    [["Identity/get", { accountId: account.value.accountId, ids: null }, "i"]],
    client.timeoutMs,
    USING
  );
  return sent
    .andThen((responses) =>
      listOf(responses, "i", "Identity/get", identitySchema)
    )
    .map((identities) => ({
      accountId: account.value.accountId,
      identities,
    }));
};

/**
 * Creates one Identity with Identity/set. Its email defaults to the credential's own address on
 * its primary Account; the server requires an Address of the Account and the admin Role.
 */
export const createIdentity = async (
  profile: Profile,
  input: { accountId?: string; email?: string; name?: string },
  runtime: JmapRuntime
): Promise<Result<unknown, CliProblem>> => {
  const client = jmapClient(profile, runtime);
  const account = await target(client, input.accountId);
  if (account.isErr()) {
    return account;
  }
  const email = input.email ?? account.value.email;
  if (email === undefined) {
    return Result.err({
      code: "invalidArguments",
      message: `Pass --email: Account ${account.value.accountId} is not this credential's primary Account, so it has no default address`,
      status: 400,
    });
  }
  const create = {
    email,
    ...(input.name === undefined ? {} : { name: input.name }),
  };
  const sent = await client.api(
    [
      [
        "Identity/set",
        { accountId: account.value.accountId, create: { identity: create } },
        "s",
      ],
    ],
    client.timeoutMs,
    USING
  );
  return (
    sent
      .andThen((responses) =>
        createdBy(responses, "s", "Identity/set", "identity")
      )
      // Without the admin Role the call or the create is `forbidden`; it exits as a 403 does.
      .mapError((problem) =>
        problem.code === "forbidden" ? { ...problem, status: 403 } : problem
      )
      .map((created) => ({
        accountId: account.value.accountId,
        ...create,
        id: created.id,
      }))
  );
};
