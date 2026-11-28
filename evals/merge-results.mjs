// Merges results files of the evals into one (0.99.16, decision 88: the baseline of 0.99.15 from its
// A/B and its recording). Each file after the first adds only the runs of a model and case that no
// file before it has, so a case recorded once fills a gap and does not add a fourth run to a case
// run three times. The runs keep their numbers, answers and facts as they were.
//
//   node evals/merge-results.mjs --out evals/baseline/0.99.15.json --title "Eval baseline: 0.99.15" a.json b.json …
//
// Write its report after with: node evals/cli.mjs report --results <out> --baseline none --notes notes.md
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
let out;
let title;
const inputs = [];
for (let index = 0; index < args.length; index++) {
  if (args[index] === "--out") out = args[++index];
  else if (args[index] === "--title") title = args[++index];
  else inputs.push(args[index]);
}
if (!out || inputs.length === 0) {
  console.error("Usage: node evals/merge-results.mjs --out merged.json [--title \"...\"] first.json more.json …");
  process.exit(2);
}

const runs = [];
const seen = new Set();
const added = [];
for (const file of inputs) {
  const results = JSON.parse(readFileSync(file, "utf8"));
  const own = new Set();
  let count = 0;
  for (const run of results.runs) {
    const key = `${run.model}\u0000${run.case}`;
    if (seen.has(key)) continue;
    own.add(key);
    runs.push(run);
    count++;
  }
  for (const key of own) seen.add(key);
  added.push(`${file}: ${count} runs of ${own.size} cases`);
}
// By model, then each case where it first came, then by run.
const firstAt = new Map();
runs.forEach((run, index) => firstAt.has(`${run.model}\u0000${run.case}`) || firstAt.set(`${run.model}\u0000${run.case}`, index));
runs.sort((left, right) => left.model.localeCompare(right.model) || firstAt.get(`${left.model}\u0000${left.case}`) - firstAt.get(`${right.model}\u0000${right.case}`) || left.run - right.run);
writeFileSync(out, `${JSON.stringify({ title: title ?? "Merged results", notes: [], runs }, null, 1)}\n`);
console.log(`${out}: ${runs.length} runs.\n${added.join("\n")}`);
