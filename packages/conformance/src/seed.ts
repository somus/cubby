import type { DevServer } from "./server";

/** One seeded User: their Personal Account, primary Address and an app password. */
export interface SeededUser {
  address: string;
  userId: string;
  accountId: string;
  appPassword: string;
}

export interface Fixtures {
  domain: string;
  /**
   * An Operator admin credential (the Fastmail adapter makes its Users with it): locally the seeded
   * Operator's; on staging an app password minted for the run and revoked at its end.
   */
  operator: Pick<SeededUser, "appPassword">;
  /**
   * Staging only: the prefix every User the run makes starts with (`ct-<time>-<random>-<mode>-`), and the
   * `eraseAfterMs` their deletes carry, so the run's cleanup finds and erases them all; and the
   * `locationHint` they are made with.
   */
  addressPrefix?: string;
  eraseAfterMs?: number;
  locationHint?: string;
  primary: SeededUser;
  secondary: SeededUser;
  /** A Shared Account the primary User holds a `member` Grant on (cross-Account tests). */
  sharedAccountId: string;
}

interface SeedResponse {
  appPassword: string;
  operator: { account: { id: string }; user: { id: string } };
  users: { account: { id: string }; user: { id: string } }[];
  account: { id: string };
}

const DOMAIN = "conformance.test";

const json = async <T>(response: Response, what: string): Promise<T> => {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${what}: HTTP ${response.status} ${text}`);
  }
  return JSON.parse(text) as T;
};

const post = (
  server: DevServer,
  pathname: string,
  token: string,
  body: unknown
) =>
  server.request(pathname, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    method: "POST",
  });

const appPassword = async (
  server: DevServer,
  operatorSecret: string,
  userId: string
): Promise<string> => {
  const created = await json<{ secret: string }>(
    await post(server, "/admin/app-passwords", operatorSecret, {
      label: "conformance",
      userId,
    }),
    "create app password"
  );
  return created.secret;
};

export const USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:submission",
];

/**
 * Seeds a fresh server through the real admin API: `POST /admin/dev/seed` bootstraps the Operator
 * and a `ready` Domain with a primary and a secondary User and one Shared Account; then a `member`
 * Grant gives the primary User the Shared Account, and each User gets an app password. Each User's
 * Account starts with an Identity for their Address, named after them, at its first use.
 */
export const seedFixtures = async (server: DevServer): Promise<Fixtures> => {
  const address = (local: string) => `${local}@${DOMAIN}`;
  const seeded = await json<SeedResponse>(
    await post(server, "/admin/dev/seed", server.bootstrapToken, {
      account: { displayName: "Shared", name: "shared" },
      setup: {
        accessAudience: "conformance",
        accessCertsUrl:
          "https://conformance.cloudflareaccess.com/cdn-cgi/access/certs",
        address: address("operator"),
        canonicalHost: server.canonicalHost,
        displayName: "Operator",
        domain: DOMAIN,
      },
      users: [
        { address: address("primary"), displayName: "Primary" },
        { address: address("secondary"), displayName: "Secondary" },
      ],
    }),
    "dev seed"
  );
  const [primaryUser, secondaryUser] = seeded.users;
  if (!(primaryUser && secondaryUser)) {
    throw new Error("dev seed returned fewer than two Users");
  }
  const operatorSecret = seeded.appPassword;
  await json(
    await post(server, "/admin/grants", operatorSecret, {
      accountId: seeded.account.id,
      role: "member",
      userId: primaryUser.user.id,
    }),
    "grant the Shared Account"
  );
  const user = async (
    local: string,
    created: SeedResponse["users"][number]
  ): Promise<SeededUser> => ({
    accountId: created.account.id,
    address: address(local),
    appPassword: await appPassword(server, operatorSecret, created.user.id),
    userId: created.user.id,
  });
  const fixtures: Fixtures = {
    domain: DOMAIN,
    operator: { appPassword: operatorSecret },
    primary: await user("primary", primaryUser),
    secondary: await user("secondary", secondaryUser),
    sharedAccountId: seeded.account.id,
  };
  return fixtures;
};
