#!/usr/bin/env node
// The complexity budget of src/ (npm run check:budget, part of npm run check; the "budget" step of
// CI). Four numbers that showed the trouble of 0.99.16 and 0.99.17, measured from the source and
// compared with scripts/budget.json:
//
//   symbolKeys           registered symbols (`Symbol.for`): a side channel between modules
//   functionsOver150     functions of more than 150 lines
//   longestFunction      the lines of the longest function
//   largestFile          the lines of the largest file
//
// A number may go down in a pull request, never up without a reason: a change that raises one
// fails here, and passes once scripts/budget.json is raised in the same pull request with a line
// in its description saying why (CONTRIBUTING.md, "Before a change grows the code"). A change that
// lowers one says so, and the budget is lowered to it, so that the gain is kept.
//
//   node scripts/check-budget.mjs           # compare
//   node scripts/check-budget.mjs --write   # write the numbers of this checkout to scripts/budget.json
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BUDGET = path.join(ROOT, "scripts", "budget.json");
const LONG = 150;

function sources(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? sources(file) : entry.name.endsWith(".ts") ? [file] : [];
  });
}

const isFunction = (node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);

/** The name a reader would call a function by: its own, or that of what it is assigned to. */
function nameOf(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isConstructorDeclaration(node)) return "constructor";
  const parent = node.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) && ts.isIdentifier(parent.name)) return parent.name.text;
  return "(a function with no name)";
}

const measured = { symbolKeys: 0, functionsOver150: 0, longestFunction: 0, largestFile: 0 };
const where = { symbolKeys: [], functionsOver150: [], longestFunction: "", largestFile: "" };
for (const file of sources(path.join(ROOT, "src")).sort()) {
  const text = readFileSync(file, "utf8");
  const shown = path.relative(ROOT, file).split(path.sep).join("/");
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  if (lines > measured.largestFile) {
    measured.largestFile = lines;
    where.largestFile = shown;
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const line = (position) => source.getLineAndCharacterOfPosition(position).line + 1;
  const walk = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "for" && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Symbol") {
      measured.symbolKeys++;
      where.symbolKeys.push(`${shown}:${line(node.getStart())}`);
    }
    if (isFunction(node)) {
      const first = line(node.getStart());
      const length = line(node.getEnd()) - first + 1;
      const label = `${nameOf(node)} (${shown}:${first}, ${length} lines)`;
      if (length > LONG) {
        measured.functionsOver150++;
        where.functionsOver150.push(label);
      }
      if (length > measured.longestFunction) {
        measured.longestFunction = length;
        where.longestFunction = label;
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
}

if (process.argv.includes("--write")) {
  writeFileSync(BUDGET, `${JSON.stringify(measured, null, 2)}\n`);
  console.log(`Wrote scripts/budget.json: ${JSON.stringify(measured)}`);
  process.exit(0);
}

const budget = JSON.parse(readFileSync(BUDGET, "utf8"));
const detail = (name) => (Array.isArray(where[name]) ? where[name].join("\n    ") : where[name]);
const over = Object.keys(measured).filter((name) => measured[name] > budget[name]);
const under = Object.keys(measured).filter((name) => measured[name] < budget[name]);
for (const name of Object.keys(measured)) console.log(`${name}: ${measured[name]} (budget ${budget[name]})`);
if (over.length) {
  for (const name of over) console.error(`\n${name} grew from ${budget[name]} to ${measured[name]}:\n    ${detail(name)}`);
  console.error("\nA number of the budget went up. Make the change smaller, or raise scripts/budget.json in this pull request and say why in its description (CONTRIBUTING.md, \"Before a change grows the code\").");
  process.exit(1);
}
if (under.length) {
  console.error(`\n${under.join(", ")} went down: lower scripts/budget.json to keep the gain (node scripts/check-budget.mjs --write).`);
  process.exit(1);
}
