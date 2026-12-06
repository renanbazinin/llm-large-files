#!/usr/bin/env node
// Checks that `llm-large-files/client` bundles for the browser (the "package" job of
// .github/workflows/ci.yml, after `npm run build`). The entry is for a page: one import of a Node
// module anywhere in what it loads breaks the page's build, as importing the package's root does.
// test/client-entry.test.ts walks the import graph of src/; this bundles dist/, the files that are
// published, with a real bundler set to the browser, so it also catches what only the build adds.
//
//   node scripts/check-client-bundle.mjs
//
// Needs dist/ (npm run build) and the checkout's dev dependencies (npm ci): esbuild is one of them.
// It prints the size of the bundle, and exits 1 with esbuild's errors when the entry does not bundle.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "dist", "client", "index.js");
if (!existsSync(entry)) {
  console.error("dist/client/index.js is not there: run npm run build first.");
  process.exit(1);
}

try {
  const result = await build({ entryPoints: [entry], bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, logLevel: "silent" });
  const text = result.outputFiles[0].text;
  // A bundle that bundled is not enough: a Node global used without an import would still load, and fail in the page.
  const globals = [...new Set(text.match(/\bprocess\.(?:env|versions|platform|cwd|nextTick|hrtime)\b|\bBuffer\.(?:from|alloc|byteLength|isBuffer|concat)\b|\brequire\(/g) ?? [])];
  if (globals.length > 0) {
    console.error(`llm-large-files/client bundles, but its code uses ${globals.join(", ")}, which a browser does not have.`);
    process.exit(1);
  }
  // The root entry is the control: it loads the stores, which import node:fs, so it must not bundle.
  const control = await build({ entryPoints: [path.join(root, "dist", "index.js")], bundle: true, platform: "browser", format: "esm", write: false, logLevel: "silent" }).then(() => true, () => false);
  if (control) {
    console.error("The package's root entry bundled for the browser too: this check no longer tells a browser-safe entry from one that is not.");
    process.exit(1);
  }
  console.log(`llm-large-files/client bundles for the browser: ${text.length.toLocaleString("en-US")} characters, no Node import.`);
} catch (error) {
  console.error("llm-large-files/client does not bundle for the browser:");
  for (const problem of error?.errors ?? [{ text: String(error) }]) console.error(`  ${problem.location ? `${path.relative(root, problem.location.file)}:${problem.location.line}: ` : ""}${problem.text}`);
  process.exit(1);
}
