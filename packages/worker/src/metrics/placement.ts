// Where Accounts run and where their users enter Cloudflare. Entry
// colos come from the `performance` points of JMAP methods, which carry the colo the request
// entered at (blob6); an Account's object is observed through the GraphQL Analytics API, whose
// Durable Object invocations carry the colo that ran them and the object's name. Both are mapped to
// `locationHint` regions with a small table of colos.
import { withTimeout } from "../timeout";
import type { MetricsSql } from "./query";

/** The `locationHint` regions an observed colo maps to; `apac` itself is never a colo's region. */
export type PlacementRegion =
  | "wnam"
  | "enam"
  | "sam"
  | "weur"
  | "eeur"
  | "apac-ne"
  | "apac-se"
  | "oc"
  | "afr"
  | "me";

/**
 * Cloudflare colos (IATA codes) by the hint region nearest them: every colo that hosted Durable
 * Objects on 2026-10-15, per https://where.durableobjects.live/, and the common entry colos around
 * them. India's colos map to `apac-se`, where an object created from India
 * lands (Singapore). A colo not listed has no region and raises no warning.
 */
const REGION_COLOS: Readonly<Record<PlacementRegion, string>> = {
  afr: "JNB CPT DUR LOS ACC NBO MBA DAR ADD KGL EBB LAD MPM CAI ALG TUN CMN DKR",
  "apac-ne": "NRT HND KIX ITM FUK OKA CTS NGO ICN GMP PUS TPE KHH",
  "apac-se":
    "SIN KUL PEN JHB BKK HKG CGK MNL CEB SGN HAN DPS RGN PNH CMB DAC KTM BOM DEL MAA BLR HYD CCU AMD COK PNQ NAG IXC CJB BBI PAT KNU LUH JRG BDQ UDR AIP AGR CNN",
  eeur: "WAW PRG VIE BUD OTP SOF ATH BEG ZAG LJU KBP KIV RIX TLL VNO IST KRK SKG",
  enam: "IAD EWR JFK BOS ORD ATL MIA DFW IAH AUS SAT MSP DTW CLT PHL PIT CLE CMH IND BNA MCI STL TPA MCO RDU RIC JAX MEM OMA BUF YYZ YUL YOW YHZ YWG MEX QRO GDL MTY",
  me: "DXB AUH DOH BAH KWI MCT RUH JED DMM AMM BEY TLV HFA BGW EVN TBS GYD ISB KHI LHE",
  oc: "SYD MEL BNE PER ADL AKL CHC WLG CBR HBA NOU PPT",
  sam: "GRU GIG CWB POA BSB FOR REC SSA BEL MAO EZE SCL LIM BOG UIO MDE PTY SJO ASU MVD CCS GYE",
  weur: "LHR LGW MAN EDI DUB ORK CDG MRS LYS BOD AMS RTM BRU LUX FRA DUS HAM MUC STR TXL BER CGN ZRH GVA BSL MXP FCO PMO NAP MAD BCN VLC AGP LIS OPO CPH OSL ARN HEL GOT",
  wnam: "SEA PDX SJC SFO OAK LAX SAN LAS PHX DEN SLC YVR YYC YEG ABQ BOI FAT SMF ANC HNL TUS",
};

const COLO_REGION: ReadonlyMap<string, PlacementRegion> = new Map(
  Object.entries(REGION_COLOS).flatMap(([region, colos]) =>
    colos.split(" ").map((colo) => [colo, region as PlacementRegion] as const)
  )
);

/** The hint region of a colo, or null for a colo the table does not list. */
export const regionOfColo = (colo: string | null): PlacementRegion | null =>
  colo === null ? null : (COLO_REGION.get(colo.toUpperCase()) ?? null);

/** Pairs close enough that a move between them gains little: no warning. */
const NEAR: ReadonlySet<string> = new Set(["weur:eeur", "wnam:enam"]);

/** True when an Account in `placed` is far from users entering in `entry`. */
export const regionsDrift = (
  placed: PlacementRegion,
  entry: PlacementRegion
): boolean =>
  placed !== entry &&
  !NEAR.has(`${placed}:${entry}`) &&
  !NEAR.has(`${entry}:${placed}`);

/** How long back entry colos and observed objects are read. */
const PLACEMENT_WINDOW_MS = 7 * 86_400_000;

export interface ColoCount {
  colo: string;
  requests: number;
}

/** Only what a colo code or an Account id can be reaches the result. */
const COLO = /^[A-Z]{3}$/u;
const NAME = /^[a-z2-7]{1,64}(?:-g\d{1,6})?$/u;

/**
 * JMAP requests per Account and entry colo over the window, most first, from the `performance`
 * points of methods (one per method name and request, weighted by their call counts).
 */
export const entryColos = async (
  sql: MetricsSql,
  dataset: string,
  now: number
): Promise<Map<string, ColoCount[]>> => {
  if (!/^cubby_[a-z]+$/u.test(dataset)) {
    throw new Error("Refusing an SQL table outside the cubby datasets");
  }
  const rows = await sql(
    `SELECT blob1 AS account, blob6 AS colo, SUM(_sample_interval * double1) AS requests FROM ${dataset} WHERE timestamp >= toDateTime(${Math.floor((now - PLACEMENT_WINDOW_MS) / 1000)}) AND startsWith(index1, 'performance:method:') AND blob6 != '' GROUP BY account, colo ORDER BY requests DESC LIMIT 5000`
  );
  const byAccount = new Map<string, ColoCount[]>();
  for (const row of rows) {
    const accountId = String(row.account ?? "");
    const colo = String(row.colo ?? "");
    const requests = Number(row.requests ?? 0);
    if (!(NAME.test(accountId) && COLO.test(colo)) || !(requests > 0)) {
      continue;
    }
    const list = byAccount.get(accountId) ?? [];
    list.push({ colo, requests: Math.round(requests) });
    byAccount.set(accountId, list);
  }
  return byAccount;
};

/** Posts one GraphQL query to the Cloudflare API and answers its `data`. */
export type GraphQl = (query: string) => Promise<unknown>;

/**
 * The Cloudflare GraphQL Analytics API, with the same token and budget as the SQL API. Null when
 * the token or the account id is missing, as in local dev.
 */
export const graphQl = (
  token: string | undefined,
  accountId: unknown,
  take: () => Promise<void>
): GraphQl | null => {
  if (!token || typeof accountId !== "string" || accountId === "") {
    return null;
  }
  return async (query) => {
    await take();
    return withTimeout(10_000, async (signal) => {
      const response = await fetch(
        "https://api.cloudflare.com/client/v4/graphql",
        {
          body: JSON.stringify({ query }),
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          method: "POST",
          signal,
        }
      );
      const body = (await response.json()) as {
        data?: unknown;
        errors?: { message?: string }[] | null;
      };
      if (!response.ok || (body.errors?.length ?? 0) > 0) {
        throw new Error(
          `GraphQL Analytics failed: ${String(body.errors?.[0]?.message ?? response.status).slice(0, 200)}`
        );
      }
      return body.data;
    });
  };
};

/** The invocation groups a GraphQL answer holds, each with its object's name, colo and count. */
interface InvocationGroup {
  sum?: { requests?: number };
  dimensions?: { coloCode?: string; name?: string };
}

const groupsOf = (data: unknown): InvocationGroup[] =>
  (
    data as {
      viewer?: {
        accounts?: {
          durableObjectsInvocationsAdaptiveGroups?: InvocationGroup[];
        }[];
      };
    }
  ).viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups ?? [];

/** A group's object name, colo and invocations, empty where the answer left them out. */
const groupValues = (group: InvocationGroup) => ({
  colo: group.dimensions?.coloCode ?? "",
  name: group.dimensions?.name ?? "",
  requests: group.sum?.requests ?? 0,
});

/** Keeps, per object name, the colo with the most invocations. */
const keepBusiest = (
  observed: Map<string, ColoCount>,
  group: InvocationGroup
): void => {
  const { colo, name, requests } = groupValues(group);
  const best = observed.get(name);
  if (COLO.test(colo) && (!best || requests > best.requests)) {
    observed.set(name, { colo, requests });
  }
};

/** Only what an account tag and a Worker name can be reaches the query. */
const queryable = (accountTag: string, scriptName: string): boolean =>
  /^[a-f0-9]{32}$/u.test(accountTag) && /^[a-z0-9-]{1,63}$/u.test(scriptName);

/**
 * The colo that ran each named Durable Object of the Worker over the window, by most invocations:
 * the object's actual location, as Cloudflare's own analytics record it.
 */
export const observedColos = async (
  query: GraphQl,
  accountTag: string,
  scriptName: string,
  names: readonly string[],
  now: number
): Promise<Map<string, ColoCount>> => {
  const valid = names.filter((name) => NAME.test(name));
  const observed = new Map<string, ColoCount>();
  if (!queryable(accountTag, scriptName)) {
    return observed;
  }
  const since = new Date(now - PLACEMENT_WINDOW_MS).toISOString();
  for (let start = 0; start < valid.length; start += 200) {
    const batch = valid.slice(start, start + 200);
    // oxlint-disable-next-line no-await-in-loop -- one query per batch of names, in turn
    const data = await query(
      `{ viewer { accounts(filter: {accountTag: "${accountTag}"}) { durableObjectsInvocationsAdaptiveGroups(limit: 5000, filter: {scriptName: "${scriptName}", datetime_geq: "${since}", name_in: ${JSON.stringify(batch)}}) { sum { requests } dimensions { coloCode name } } } } }`
    );
    for (const group of groupsOf(data)) {
      keepBusiest(observed, group);
    }
  }
  return observed;
};
