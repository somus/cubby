// Seeded text for the benches that parse messages: the same words on every run.

/** A seeded generator of values below 2^31 - 1 (Park and Miller's). */
export const prng = (seed: number) => {
  let state = (seed % 2_147_483_646) + 1;
  return (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state;
  };
};

/** `bytes` of random lower-case words, each new to the index more often than not. */
export const words = (seed: number, bytes: number): string => {
  const rand = prng(seed);
  const out: string[] = [];
  let length = 0;
  while (length < bytes) {
    const n = 3 + (rand() % 8);
    let word = "";
    for (let i = 0; i < n; i += 1) {
      word += String.fromCodePoint(97 + (rand() % 26));
    }
    out.push(word);
    length += n + 1;
  }
  return out.join(" ").replaceAll(/(?<line>.{72}) /gu, "$<line>\r\n");
};
