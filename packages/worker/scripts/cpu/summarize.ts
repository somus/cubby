// Self and total time per function of a V8 .cpuprofile, as a table: `bun summarize.ts <file>
// [--top N] [--under <function>] [--by file]`. `--under` keeps only samples with that function
// on the stack, so one phase of a scenario can be read alone; `--not <function>` drops them
// (an async continuation has no caller on its stack, so `--not seeded` keeps a request's whole work).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface Node {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}
interface Profile {
  nodes: Node[];
  samples: number[];
  timeDeltas: number[];
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const [file] = args;
if (!file) {
  throw new Error(
    "usage: summarize.ts <file.cpuprofile> [--top N] [--under fn] [--not fn] [--by file]"
  );
}
const top = Number(flag("--top") ?? 40);
const under = flag("--under");
const not = flag("--not");
const byFile = flag("--by") === "file";

const profile = JSON.parse(readFileSync(file, "utf-8")) as Profile;
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const parent = new Map<number, number>();
for (const n of profile.nodes) {
  for (const c of n.children ?? []) {
    parent.set(c, n.id);
  }
}

const shortUrl = (url: string): string => {
  const own =
    /packages\/(?<pkg>[^/]+)\/(?:src|test|scripts)\/(?<rest>.+)$/u.exec(
      url
    )?.groups;
  if (own) {
    return `${own.pkg}/${own.rest}`;
  }
  const dependency = /node_modules\/(?<rest>.+)$/u.exec(url)?.groups;
  return dependency ? `nm/${dependency.rest}` : url.replace(/^.*\//u, "");
};
const keyOf = (n: Node): string => {
  const { functionName, url, lineNumber } = n.callFrame;
  if (byFile) {
    return url === "" ? `(${functionName || "native"})` : shortUrl(url);
  }
  const name = functionName || "(anonymous)";
  if (url === "") {
    return `(${name})`;
  }
  return lineNumber < 0
    ? `${name}  ${shortUrl(url)}`
    : `${name}  ${shortUrl(url)}:${lineNumber + 1}`;
};

// The bundle loses file names; a `//` comment of each module's path precedes its code, so map a
// bundle frame back to its source file. Its line is not the source's (types and comments are
// stripped), so it is dropped.
const bundleFiles = new Map<string, { line: number; path: string }[]>();
const sourceOf = (n: Node): Node => {
  const { url, lineNumber } = n.callFrame;
  if (!url.endsWith(".mjs")) {
    return n;
  }
  let marks = bundleFiles.get(url);
  if (!marks) {
    marks = [];
    const lines = readFileSync(fileURLToPath(url), "utf-8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const source = /^\/\/ (?<source>\S+\.(?:ts|js|mjs))$/u.exec(
        lines[i] ?? ""
      )?.groups?.source;
      if (source) {
        marks.push({ line: i, path: source });
      }
    }
    bundleFiles.set(url, marks);
  }
  let found = { line: 0, path: url };
  for (const mark of marks) {
    if (mark.line > lineNumber) {
      break;
    }
    found = mark;
  }
  return {
    ...n,
    callFrame: { ...n.callFrame, lineNumber: -1, url: found.path },
  };
};

const self = new Map<string, number>();
const total = new Map<string, number>();
let all = 0;
for (const [i, sampled] of profile.samples.entries()) {
  const dt = (profile.timeDeltas[i] ?? 0) / 1000;
  const stack: Node[] = [];
  for (
    let id: number | undefined = sampled;
    id !== undefined;
    id = parent.get(id)
  ) {
    stack.push(sourceOf(byId.get(id) as Node));
  }
  if (under && !stack.some((n) => n.callFrame.functionName === under)) {
    continue;
  }
  if (not && stack.some((n) => n.callFrame.functionName === not)) {
    continue;
  }
  const [leaf] = stack;
  // The profiler's own start and stop calls are not the program's work.
  if (
    !leaf ||
    leaf.callFrame.functionName === "(idle)" ||
    leaf.callFrame.url === "node:inspector"
  ) {
    continue;
  }
  all += dt;
  const leafKey = keyOf(leaf);
  self.set(leafKey, (self.get(leafKey) ?? 0) + dt);
  for (const key of new Set(stack.map(keyOf))) {
    total.set(key, (total.get(key) ?? 0) + dt);
  }
}

const pct = (v: number) => `${((100 * v) / all).toFixed(1).padStart(5)}%`;
console.log(
  `${file}${under ? ` under ${under}` : ""}: ${all.toFixed(0)} ms sampled`
);
console.log("   self ms        total ms");
for (const [key, value] of [...self]
  .toSorted((a, b) => b[1] - a[1])
  .slice(0, top)) {
  const t = total.get(key) ?? 0;
  console.log(
    `${value.toFixed(1).padStart(8)} ${pct(value)} ${t.toFixed(1).padStart(8)} ${pct(t)}  ${key}`
  );
}
