// UTS #39 skeletons from the generated confusables table.
import { CONFUSABLES_DATA } from "./generated/confusables";

let table: Map<number, string> | null = null;

const load = (): Map<number, string> => {
  if (table !== null) {
    return table;
  }
  const map = new Map<number, string>();
  for (const entry of CONFUSABLES_DATA.join("").split(" ")) {
    const [target = "", sources = ""] = entry.split("=");
    const text = String.fromCodePoint(
      ...target.split(".").map((part) => Number.parseInt(part, 36))
    );
    for (const source of sources.split(",")) {
      map.set(Number.parseInt(source, 36), text);
    }
  }
  table = map;
  return map;
};

/**
 * The UTS #39 skeleton: NFD, map every code point through confusables.txt, NFD again.
 * Two strings with equal skeletons are visually confusable.
 */
export const skeleton = (input: string): string => {
  const map = load();
  let out = "";
  for (const char of input.normalize("NFD")) {
    out += map.get(char.codePointAt(0) ?? 0) ?? char;
  }
  return out.normalize("NFD");
};
