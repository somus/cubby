// Email Routing rules as Cubby names, matches and owns them (ADR 0017,
// docs/adr/0017-subdomain-domains-route-by-address-rules.md), and the limits Cloudflare puts on
// them. Pure functions over the rules API's objects.

/**
 * Cloudflare's cap on Email Routing rules "per domain" (Email Routing limits). Rules belong to a
 * zone, so Cubby counts every rule of the zone against it: unverified, and the safe reading.
 */
export const ROUTING_RULE_LIMIT = 200;
/** The plan warns once the zone has this many routing rules. */
const ROUTING_RULE_WARNING = 180;
/** The longest literal matcher value the rules API accepts. */
export const ROUTING_LITERAL_MAX = 90;
/** Cubby names its routing rules `cubby[<worker>]: <address>`. */
export const ROUTING_RULE_PREFIX = "cubby";

export interface RoutingRule {
  id?: string;
  tag?: string;
  name?: string;
  enabled?: boolean;
  matchers?: { type: string; field?: string; value?: string }[];
  actions?: { type: string; value?: string[] }[];
}

/** The address a rule's single literal `to` matcher names, lowercased; null for any other rule. */
const ruleAddress = (rule: RoutingRule): string | null => {
  const [matcher, ...rest] = rule.matchers ?? [];
  return rest.length === 0 &&
    matcher?.type === "literal" &&
    (matcher.field ?? "to") === "to" &&
    typeof matcher.value === "string"
    ? matcher.value.toLowerCase()
    : null;
};

/** The name Cubby gives the rule that routes `address` to `worker`. */
export const ruleName = (worker: string, address: string): string =>
  `${ROUTING_RULE_PREFIX}[${worker}]: ${address}`;

/** The Worker a rule's first action hands mail to, or null. */
export const workerTarget = (
  actions: RoutingRule["actions"]
): string | null => {
  const action = actions?.[0];
  return action?.type === "worker" ? (action.value?.[0] ?? null) : null;
};

/** A rule on the hostname, with the address of its one literal `to` matcher and whether Cubby owns it. */
export interface HostRule {
  rule: RoutingRule;
  address: string;
  owned: boolean;
}

/**
 * Cubby owns a rule only when its name is exactly the one this Worker gives the address its
 * matcher names, and its one action hands mail to this Worker. Every other rule is foreign: one
 * named like ours but pointing at another Worker (another deployment) or made by hand included.
 */
const ownedBy = (rule: RoutingRule, address: string, worker: string): boolean =>
  rule.name === ruleName(worker, address) &&
  rule.actions?.length === 1 &&
  workerTarget(rule.actions) === worker;

/** Whether `rule` is the enabled rule Cubby makes to route `address` to `worker`. */
export const routesAs = (
  rule: RoutingRule,
  address: string,
  worker: string
): boolean =>
  ruleAddress(rule) === address &&
  ownedBy(rule, address, worker) &&
  rule.enabled === true;

/** An enabled rule Cubby does not own. */
export const foreignRule = ({ owned, rule }: HostRule): boolean =>
  !owned && rule.enabled !== false;

/** What a conflict entry shows of a rule's action: its target, else its type. */
export const actionLabel = (actions: RoutingRule["actions"]): string => {
  const action = actions?.[0];
  return action?.value?.[0] ?? action?.type ?? "unknown";
};

/** A `rules` Domain's plan warnings: near the zone's rule cap, and plus-addressing that will not route. */
export const rulesWarnings = (
  zoneName: string,
  rules: number,
  subaddressing: boolean
): string[] => [
  ...(rules >= ROUTING_RULE_WARNING
    ? [
        `the zone ${zoneName} already has ${rules} of Cloudflare's ${ROUTING_RULE_LIMIT} routing rules; each Address needs one`,
      ]
    : []),
  ...(subaddressing
    ? []
    : [
        "subaddressing is off for the zone, so plus-addressed mail to this Domain is refused; it is a zone-wide Email Routing setting Cubby does not change",
      ]),
];

/** The rules whose literal matcher is an address on `host`, each marked owned by `worker` or not. */
export const rulesOnHost = (
  rules: RoutingRule[],
  host: string,
  worker: string
): HostRule[] => {
  const suffix = `@${host.toLowerCase()}`;
  return rules.flatMap((rule) => {
    const address = ruleAddress(rule);
    return address?.endsWith(suffix) === true
      ? [{ address, owned: ownedBy(rule, address, worker), rule }]
      : [];
  });
};
