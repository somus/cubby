/** The fixed seed pull requests run the guard tests with. */
const DEFAULT_SEED = 20_261_013;

/**
 * The guard tests' seed from `GUARD_SEED`: the fixed seed when it is unset or empty, else its value,
 * which must be a non-negative integer. Anything else throws, so a typo never runs a silent default,
 * and both tiers read the same value the same way.
 */
export const guardSeed = (raw: string | undefined): number => {
  if (raw === undefined || raw === "") {
    return DEFAULT_SEED;
  }
  const seed = Number(raw);
  if (!(/^\d+$/u.test(raw) && Number.isSafeInteger(seed))) {
    throw new Error(
      `GUARD_SEED must be a non-negative integer, not ${JSON.stringify(raw)}`
    );
  }
  return seed;
};
