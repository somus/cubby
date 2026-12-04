// What the fastmail runner decides from its preflight (`perl/preflight.pl`, run by `src/fastmail/fastmail.ts`
// before any test): which address family the Perl suite connects over, and whether one request is
// fast enough to start. IO::Socket::IP has no happy eyeballs: it tries a host's addresses in turn,
// each with LWP's whole 60 s timeout, so a dead IPv6 path costs every request a minute per IPv6
// address, and every test file then dies at the runner's 180 s timeout with nothing printed.

/** One `preflight.pl probe` result: a connect to the origin over one address family. */
export interface FamilyProbe {
  family: "inet6" | "inet";
  /** How many addresses of the family the host has. */
  addresses: number;
  seconds: number;
  /** Why the connect failed, when the host has addresses of the family. */
  error?: string;
}

/** `CUBBY_IP_FAMILY` for the tests: the system's order, or IPv4 only. */
export type IpFamily = "any" | "inet";

/** Seconds the probe gives each address before it counts as unreachable. */
export const PROBE_TIMEOUT_S = 5;

/** A slower request would carry a test file's dozens of requests toward the 180 s timeout. */
const REQUEST_LIMIT_S = 10;

const NAMES = { inet: "IPv4", inet6: "IPv6" } as const;

const describeProbe = (probe: FamilyProbe | undefined): string => {
  if (probe === undefined || probe.addresses === 0) {
    return "no addresses";
  }
  return probe.error?.trim() || `connected in ${probe.seconds.toFixed(1)} s`;
};

/**
 * IPv4 only when the host has IPv6 addresses and none of them connects but IPv4 does; otherwise the
 * system's order, so a healthy IPv6 path stays in use. Throws when neither family connects.
 */
export const chooseFamily = (
  origin: string,
  probes: FamilyProbe[]
): IpFamily => {
  const v6 = probes.find((probe) => probe.family === "inet6");
  const v4 = probes.find((probe) => probe.family === "inet");
  const connects = (probe: FamilyProbe | undefined) =>
    probe !== undefined && probe.addresses > 0 && probe.error === undefined;
  if (connects(v6)) {
    return "any";
  }
  if (connects(v4)) {
    return (v6?.addresses ?? 0) > 0 ? "inet" : "any";
  }
  throw new Error(
    `fastmail preflight: cannot connect to ${origin} over IPv6 (${describeProbe(v6)}) or IPv4 (${describeProbe(v4)}).`
  );
};

/** The family a request under `family` went over: IPv6 whenever the system's order had one. */
const familyUsed = (
  family: IpFamily,
  probes: FamilyProbe[]
): "inet6" | "inet" =>
  family === "any" &&
  probes.some((probe) => probe.family === "inet6" && probe.addresses > 0)
    ? "inet6"
    : "inet";

/** Why the run should not start, when the preflight request took longer than `REQUEST_LIMIT_S`. */
export const slowRequestProblem = (
  origin: string,
  family: IpFamily,
  probes: FamilyProbe[],
  seconds: number
): string | undefined => {
  if (seconds <= REQUEST_LIMIT_S) {
    return undefined;
  }
  const used = familyUsed(family, probes);
  const name = NAMES[used];
  const curl = `curl -${used === "inet6" ? 6 : 4} -sS -o /dev/null -w '%{time_total}\\n' ${origin}`;
  const fix =
    used === "inet6"
      ? "IPv6 connects but is slow from this machine: fix its route, or turn IPv6 off for the network service (networksetup -setv6off <service>)"
      : "the target or the route to it is slow: check the target's health and this machine's network";
  return `fastmail preflight: one request to ${origin} through the suite's Perl stack took ${seconds.toFixed(1)} s over ${name} (limit ${REQUEST_LIMIT_S} s), so every test would crawl toward its 180 s timeout. ${fix}. Measure it with: ${curl}`;
};
