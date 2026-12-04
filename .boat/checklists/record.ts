// Turns the drivers' result files into the text of each checklist's Record section: the checklist's
// own Record items, then the run (client and version, date, deployment, commit) and each step's
// outcome. Writes record.md beside each result.json and prints them all; with --write, it also
// replaces each checklist's Record section in docs/checklists/ with it (for a real run only).
//
//   bun record.ts [--write] [<run dir>]   (default $CUBBY_RUN, else ~/cubby-run)
/* oxlint-disable no-await-in-loop -- a few small files, in order */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

interface Step {
  section: string;
  title: string;
  status: "pass" | "fail" | "not run";
  detail: string;
  evidence: string[];
}

interface Result {
  checklist: string;
  client: string;
  date: string;
  commit: string;
  os: string;
  steps: Step[];
  notes: string[];
}

const write = Bun.argv.includes("--write");
const run =
  Bun.argv.slice(2).find((arg) => arg !== "--write") ??
  process.env.CUBBY_RUN ??
  path.join(process.env.HOME ?? "", "cubby-run");
const checklistsDir = path.resolve(import.meta.dir, "../../docs/checklists");

const recordSection = /^## Record\s*$[\s\S]*?(?=^## |(?![\s\S]))/mu;

/** The checklist's own Record items (`- [ ] ...`), without an earlier run's text. */
const recordItems = async (checklist: string): Promise<string[]> => {
  const doc = await readFile(
    path.join(checklistsDir, `${checklist}.md`),
    "utf-8"
  );
  const section = doc.split(/^## Record\s*$/mu)[1] ?? "";
  return section
    .split(/^## /mu)[0]
    .split("\n")
    .filter((line) => line.startsWith("- ["));
};

const format = async (result: Result): Promise<string> => {
  const counts = (["pass", "fail", "not run"] as const)
    .map(
      (status) =>
        `${result.steps.filter((step) => step.status === status).length} ${status}`
    )
    .join(", ");
  return [
    "## Record",
    "",
    ...(await recordItems(result.checklist)),
    "",
    `Run ${result.date} with ${result.client} on ${result.os}, against local wrangler dev in a Boat sandbox at commit ` +
      `${result.commit} (\`.boat/checklists/${result.checklist}\`): ${counts}.`,
    "",
    ...result.steps.map(
      (step) =>
        `- ${step.status}: ${step.section}: ${step.title}${step.detail ? `. ${step.detail}` : ""}`
    ),
    ...(result.notes.length > 0
      ? ["", ...result.notes.map((note) => `- Note: ${note}`)]
      : []),
    "",
  ].join("\n");
};

const root = path.join(run, "checklists");
const names = existsSync(root) ? await readdir(root) : [];
names.sort();
const records: string[] = [];
for (const name of names) {
  const file = path.join(root, name, "result.json");
  if (
    !existsSync(file) ||
    !existsSync(path.join(checklistsDir, `${name}.md`))
  ) {
    continue;
  }
  const text = await format(
    JSON.parse(await readFile(file, "utf-8")) as Result
  );
  await writeFile(path.join(root, name, "record.md"), text);
  if (write) {
    const doc = path.join(checklistsDir, `${name}.md`);
    const current = await readFile(doc, "utf-8");
    await writeFile(doc, current.replace(recordSection, text));
  }
  records.push(`<!-- docs/checklists/${name}.md -->\n${text}`);
}
if (records.length === 0) {
  console.error(`No result files under ${root}.`);
  process.exit(1);
}
console.log(records.join("\n"));
