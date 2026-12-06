// SEC-2 (0.99.18): `createIsolatedExtractors({ permissions: true })` runs the reader children under
// Node's permission model. A child then reads only what it must load, writes nothing and starts
// nothing; a file ingested from a path is read by the server and sent as bytes; and a child the
// model refuses fails its file with an error that says so. Off by default in 0.99.x.
//
// The children really run here, with the flag this Node takes: `--permission`, or
// `--experimental-permission` on Node 22.12, which CI's job on the floor of `engines` exercises.
import "./load-pdf-libraries.js";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect, promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLargeFiles, MemoryDocumentStore } from "../src/index.js";
import { permissionFlag } from "../src/node/isolated.js";
import { numberedPdf } from "./pdf-fixtures.js";
import { workbook, zip } from "./xlsx-fixtures.js";

/** Each opening of a file by the server (this process), as node:fs/promises makes it. */
const reads = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    reads.opened.push(String(args[0]));
    return actual.open(...args);
  };
  return { ...actual, open, default: { ...actual, open } };
});

// The children run JavaScript: the sources are compiled once, into a folder under node_modules, so
// that the optional dependencies resolve from there as they do from dist (as isolated-ingest.test.ts does).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = path.join(ROOT, "node_modules", ".cache", `llf-isolated-permissions-${process.pid}`);
type NodeModule = typeof import("../src/node/index.js");
type IsolatedModule = typeof import("../src/node/isolated.js");
let node: NodeModule;
let isolatedModule: IsolatedModule;
/** A child script that answers each file with what its process was started with, and reads nothing. */
let argsChild: string;
/** A child script that tries what the model forbids, and answers each file with how each try ended. */
let probeChild: string;

/** A child that is ready at once, and answers a job with `text`, an expression of the child's own. */
const answering = (imports: string, text: string) => [
  imports,
  'process.on("message", async (message) => {',
  '  if (message?.type !== "extract") return;',
  `  process.send({ type: "done", id: message.id, result: { text: ${text} } });`,
  "});",
  'process.on("disconnect", () => process.exit(0));',
  'process.send({ type: "ready" });',
].join("\n");

beforeAll(async () => {
  await promisify(execFile)(process.execPath, [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", path.join(ROOT, "tsconfig.build.json"), "--outDir", OUT, "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"], { cwd: ROOT });
  node = await import(pathToFileURL(path.join(OUT, "node", "index.js")).href) as NodeModule;
  isolatedModule = await import(pathToFileURL(path.join(OUT, "node", "isolated.js")).href) as IsolatedModule;
  argsChild = path.join(OUT, "node", "args-child.js");
  await writeFile(argsChild, answering("", "JSON.stringify({ execArgv: process.execArgv, path: message.path ?? null, bytes: message.bytes.byteLength })"));
  probeChild = path.join(OUT, "node", "probe-child.js");
  // Each try gives "ok", or the code of what stopped it.
  await writeFile(probeChild, answering(
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { spawnSync } from "node:child_process";',
      'import { Worker } from "node:worker_threads";',
      "const attempt = (work) => { try { work(); return \"ok\"; } catch (error) { return String(error?.code ?? error?.message ?? error); } };",
    ].join("\n"),
    [
      "JSON.stringify({",
      "  readOutside: attempt(() => readFileSync(process.env.LLF_PROBE_SECRET)),",
      "  readOwn: attempt(() => readFileSync(new URL(import.meta.url))),",
      "  write: attempt(() => writeFileSync(process.env.LLF_PROBE_OUTPUT, \"written\")),",
      "  spawn: attempt(() => { const ran = spawnSync(process.execPath, [\"-e\", \"0\"]); if (ran.error) throw ran.error; }),",
      "  worker: attempt(() => { new Worker(\"0\", { eval: true }).unref(); }),",
      "})",
    ].join("\n"),
  ));
}, 120_000);

afterAll(async () => {
  await rm(OUT, { recursive: true, force: true });
});

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "llf-isolated-permissions-"));
  reads.opened.length = 0;
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const pdfInput = { name: "report.pdf", mimeType: "application/pdf", format: "pdf" as const };
const docx = () => zip({ "word/document.xml": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>The lease ends in May.</w:t></w:r></w:p></w:body></w:document>' });
const sheet = () => workbook('<row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>East</t></is></c><c r="B2"><v>1200</v></c></row>');

describe("createIsolatedExtractors({ permissions: true }), since 0.99.18", () => {
  it("reads a PDF, a DOCX and an XLSX in children that run under the permission model, as without it", async () => {
    const guarded = node.createIsolatedExtractors({ concurrency: 1, permissions: true });
    const plain = node.createIsolatedExtractors({ concurrency: 1 });
    try {
      const files = [
        { bytes: numberedPdf(3), input: pdfInput },
        { bytes: await docx(), input: { name: "lease.docx", mimeType: "", format: "docx" as const } },
        { bytes: await sheet(), input: { name: "sales.xlsx", mimeType: "", format: "xlsx" as const } },
      ];
      for (const { bytes, input } of files) {
        const under = await guarded.extractors[input.format]!(bytes, input);
        expect(under.text.length, input.name).toBeGreaterThan(0);
        expect(under, input.name).toEqual(await plain.extractors[input.format]!(bytes, input));
      }
      expect((await guarded.extractors.docx!(await docx(), { name: "lease.docx", mimeType: "", format: "docx" })).text).toContain("The lease ends in May.");
    } finally {
      await Promise.all([guarded.close(), plain.close()]);
    }
  }, 120_000);

  it("ingests a file from a path: the server reads it, and the child is sent its bytes and no path", async () => {
    // In a folder the child may not read: it could not have read the file itself.
    const at = path.join(directory, "report.pdf");
    const pdf = numberedPdf(2);
    await writeFile(at, pdf);
    const guarded = node.createIsolatedExtractors({ concurrency: 1, permissions: true });
    const told = node.createIsolatedExtractors({ concurrency: 1, permissions: true, childScript: argsChild, formats: ["pdf"] });
    try {
      expect(guarded.extractors.pdf!.readsPath).toBe(false);
      const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), extractors: guarded.extractors });
      const meta = await files.ingest({ name: "report.pdf", source: { path: at } });
      expect(meta).toMatchObject({ format: "pdf", pages: 2, bytes: pdf.byteLength });
      expect(reads.opened).toContain(at);
      // The same document as from its bytes.
      const fromBytes = await files.ingest({ name: "report.pdf", bytes: pdf });
      expect({ ...meta, id: "", createdAt: "", expiresAt: "" }).toEqual({ ...fromBytes, id: "", createdAt: "", expiresAt: "" });

      // What the job held, as a child that only reports it saw it: the bytes, and no path, even
      // when the caller of the extractor gives one with them.
      const job = JSON.parse((await told.extractors.pdf!(pdf, { ...pdfInput, path: at })).text) as { path: string | null; bytes: number };
      expect(job).toMatchObject({ path: null, bytes: pdf.byteLength });
      const empty = JSON.parse((await told.extractors.pdf!(new Uint8Array(0), { ...pdfInput, path: at })).text) as { path: string | null; bytes: number };
      expect(empty).toMatchObject({ path: null, bytes: 0 });
    } finally {
      await Promise.all([guarded.close(), told.close()]);
    }
  }, 120_000);

  it("keeps a child from reading a file outside what it must load, from writing, and from starting a process or a worker", async () => {
    const secret = path.join(directory, "secret.env");
    const output = path.join(directory, "written.txt");
    await writeFile(secret, "API_KEY=not-for-a-parser\n");
    const env = { LLF_PROBE_SECRET: secret, LLF_PROBE_OUTPUT: output };
    const probe = async (permissions: boolean) => {
      const isolated = node.createIsolatedExtractors({ concurrency: 1, permissions, childScript: probeChild, env, formats: ["pdf"] });
      try {
        return JSON.parse((await isolated.extractors.pdf!(new Uint8Array([1]), pdfInput)).text) as Record<string, string>;
      } finally {
        await isolated.close();
      }
    };
    // Without the model the child does all of it: this is what a parser taken over could do.
    expect(await probe(false)).toEqual({ readOutside: "ok", readOwn: "ok", write: "ok", spawn: "ok", worker: "ok" });
    expect(await readFile(output, "utf8")).toBe("written");
    await rm(output);

    // With it, only its own modules are read.
    expect(await probe(true)).toEqual({ readOutside: "ERR_ACCESS_DENIED", readOwn: "ok", write: "ERR_ACCESS_DENIED", spawn: "ERR_ACCESS_DENIED", worker: "ERR_ACCESS_DENIED" });
    await expect(readFile(output, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  }, 120_000);

  it("starts the children with the flag this Node takes, the folders they must read, and the caller's options last", async () => {
    const execArgvOf = async (options: Parameters<NodeModule["createIsolatedExtractors"]>[0]) => {
      const isolated = node.createIsolatedExtractors({ concurrency: 1, childScript: argsChild, formats: ["pdf"], ...options });
      try {
        return (JSON.parse((await isolated.extractors.pdf!(new Uint8Array([1]), pdfInput)).text) as { execArgv: string[] }).execArgv;
      } finally {
        await isolated.close();
      }
    };
    const flag = permissionFlag();
    // The flag is one this Node knows: `--permission`, or its name before Node 22.13.
    expect(["--permission", "--experimental-permission"]).toContain(flag);
    expect(process.allowedNodeEnvironmentFlags.has(flag)).toBe(true);

    // Off, the default: the children's options are as before 0.99.18.
    expect(await execArgvOf({})).toEqual(["--max-old-space-size=512"]);
    expect(await execArgvOf({ permissions: false, execArgv: ["--no-warnings"] })).toEqual(["--max-old-space-size=512", "--no-warnings"]);

    const guarded = await execArgvOf({ permissions: true, execArgv: ["--no-warnings"] });
    expect(guarded.slice(0, 2)).toEqual(["--max-old-space-size=512", flag]);
    expect(guarded.at(-1)).toBe("--no-warnings");
    const allowed = guarded.filter((argument) => argument.startsWith("--allow-fs-read=")).map((argument) => argument.slice("--allow-fs-read=".length));
    expect(guarded).toHaveLength(3 + allowed.length);
    // The node_modules that the child script (one of the test's own here, in a folder under it)
    // and its dependencies are in: that one folder, since the script's own is inside it. Nothing
    // of a user: no folder above it, and not the working directory.
    const modules = realpathSync(path.join(ROOT, "node_modules"));
    // A folder by its real path, and by the path it was given by when that is another spelling of
    // it (a link, a short name on Windows): Node is started with that one. Then without those
    // inside another (below).
    const spelled = (folder: string) => isolatedModule.withoutNested([realpathSync(folder), folder, modules]);
    expect(allowed).toEqual(spelled(path.join(OUT, "node")));
    expect(allowed).toEqual(isolatedModule.childReadRoots(argsChild, true));
    // The script shipped with the package: the folder above its own, where all it imports is.
    expect(isolatedModule.childReadRoots(path.join(OUT, "node", "ingest-child.js"))).toEqual(spelled(OUT));
    // Where node_modules is no link, as in an application: the one folder.
    if (realpathSync(OUT) === OUT) expect(allowed).toEqual([modules]);

    // A caller that set the model up itself: no second flag, and the folders are still allowed.
    const own = await execArgvOf({ permissions: true, execArgv: [flag, "--allow-fs-read=/srv/fonts"] });
    expect(own.filter((argument) => argument === "--permission" || argument === "--experimental-permission")).toEqual([flag]);
    expect(own.filter((argument) => argument.startsWith("--allow-fs-read="))).toEqual([...allowed.map((folder) => `--allow-fs-read=${folder}`), "--allow-fs-read=/srv/fonts"]);
  }, 120_000);

  it("chooses the flag by what Node knows", () => {
    expect(permissionFlag({ has: (flag) => flag === "--permission" })).toBe("--permission");
    // Node 22.12, the floor of `engines`: the model is there under its first name only.
    expect(permissionFlag({ has: (flag) => flag === "--experimental-permission" })).toBe("--experimental-permission");
  });

  it("works the folders out from the child script, never from the application around it", async () => {
    // An application with its server in a bundle, a child script of its own beside it, a secret
    // in its folder, and its dependencies installed.
    const app = realpathSync(directory);
    await mkdir(path.join(app, "build"));
    await mkdir(path.join(app, "node_modules", "jszip"), { recursive: true });
    await mkdir(path.join(app, "node_modules", "llm-large-files", "dist", "node"), { recursive: true });
    await writeFile(path.join(app, "package.json"), '{ "type": "module" }');
    await writeFile(path.join(app, ".env"), "API_KEY=not-for-a-parser\n");
    const own = path.join(app, "build", "ingest-child.js");
    await writeFile(own, "");
    // Its folder, the package.json that says how its modules are read (the file alone), and the
    // node_modules its dependencies are in: not the application's folder, where the secret is.
    expect(isolatedModule.childReadRoots(own, true)).toEqual([path.join(app, "build"), path.join(app, "package.json"), path.join(app, "node_modules")]);

    // The script of the installed package, as a bundle points at it (import.meta.resolve): the
    // node_modules it is in. Its own modules are inside that folder, and are not allowed a second
    // time: Node 22.12 answers a folder allowed inside another by refusing the outer one itself,
    // and a require() inside a dependency (jszip's of "setimmediate") then finds nothing.
    const installed = path.join(app, "node_modules", "llm-large-files", "dist", "node", "ingest-child.js");
    await writeFile(installed, "");
    const modules = path.join(app, "node_modules");
    expect(isolatedModule.childReadRoots(installed, true)).toEqual([modules]);
    expect(isolatedModule.childReadRoots(installed)).toEqual([modules]);

    // The options of a child: the flag, and those folders.
    const flag = permissionFlag();
    const allow = (folder: string) => `--allow-fs-read=${folder}`;
    expect(isolatedModule.permissionArgs(installed)).toEqual([flag, allow(modules)]);
    expect(isolatedModule.permissionArgs(own, true)).toEqual([flag, allow(path.join(app, "build")), allow(path.join(app, "package.json")), allow(modules)]);
    // A folder the caller allows, outside ours: ours are all passed. (The caller's own comes after, from execArgv.)
    expect(isolatedModule.permissionArgs(installed, false, [allow(path.join(app, "fonts"))])).toEqual([flag, allow(modules)]);
    // One that holds ours, or is one of ours: those of ours are not passed inside it. Written as
    // one argument or as two, and "*" allows every read.
    expect(isolatedModule.permissionArgs(own, true, [allow(modules)])).toEqual([flag, allow(path.join(app, "build")), allow(path.join(app, "package.json"))]);
    expect(isolatedModule.permissionArgs(own, true, [allow(app)])).toEqual([flag]);
    expect(isolatedModule.permissionArgs(own, true, ["--allow-fs-read", app])).toEqual([flag]);
    expect(isolatedModule.permissionArgs(own, true, [allow(path.join(app, "*"))])).toEqual([flag]);
    expect(isolatedModule.permissionArgs(installed, false, [allow(path.join(modules, "*"))])).toEqual([flag]);
    expect(isolatedModule.permissionArgs(own, true, [flag, allow("*")])).toEqual([]);
  });

  it("allows no folder that is inside another one", () => {
    const at = (...parts: string[]) => path.join(path.sep, ...parts);
    const [app, modules, dist] = [at("srv", "app"), at("srv", "app", "node_modules"), at("srv", "app", "node_modules", "llm-large-files", "dist")];
    // In either order, the outer one stays.
    expect(isolatedModule.withoutNested([dist, modules])).toEqual([modules]);
    expect(isolatedModule.withoutNested([modules, dist])).toEqual([modules]);
    expect(isolatedModule.withoutNested([dist, modules, app])).toEqual([app]);
    // Beside it, or with a name that starts as its name does: not inside it.
    const beside = [at("srv", "app", "build"), at("srv", "app", "build-tools"), modules, at("srv", "app", "package.json")];
    expect(isolatedModule.withoutNested(beside)).toEqual(beside);
    // The same folder twice: once.
    expect(isolatedModule.withoutNested([modules, modules, dist])).toEqual([modules]);
    // Inside one of the others (what a caller allows), or one of them: left out. The others are not returned.
    expect(isolatedModule.withoutNested([modules, at("srv", "fonts")], [app])).toEqual([at("srv", "fonts")]);
    expect(isolatedModule.withoutNested([modules, dist], [modules])).toEqual([]);
    expect(isolatedModule.withoutNested([modules], [dist])).toEqual([modules]);
    // The root of the disk holds everything.
    expect(isolatedModule.withoutNested([modules, path.sep])).toEqual([path.sep]);
  });

  it("fails a file whose reader the model refuses at its start, with an error that names permissions, and what was refused in its cause", async () => {
    // A child script that loads a module from a folder beside its own, which the model does not allow.
    await mkdir(path.join(directory, "child"));
    await mkdir(path.join(directory, "elsewhere"));
    const dependency = path.join(directory, "elsewhere", "dependency.js");
    await writeFile(dependency, "export const ready = true;\n");
    const child = path.join(directory, "child", "child.js");
    await writeFile(child, `import ${JSON.stringify(pathToFileURL(dependency).href)};\n${answering("", '"read"')}`);

    const refused = node.createIsolatedExtractors({ concurrency: 1, permissions: true, childScript: child, formats: ["pdf"] });
    try {
      const error = await refused.extractors.pdf!(new Uint8Array([1]), pdfInput).then(() => undefined, (thrown: unknown) => thrown as Error & { status?: number });
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toBe("The server could not read report.pdf: Node's permission model (permissions of createIsolatedExtractors) refused its reader something it needs. The error's cause names it.");
      // The server's trouble, not the file's: a 500, and no path of the server in the message.
      expect(error!.status).toBe(500);
      expect(error!.message).not.toContain(directory);
      const cause = (error!.cause as Error).message;
      expect(cause).toContain("Node's permission model refused the reader FileSystemRead of ");
      expect(cause).toContain("dependency.js");
      // The path as a person writes it: on Windows, without the "\\?\" Node puts before it, and
      // without the two backslashes for one of its standard error.
      expect(cause.split("\n")[0]).not.toContain("\\\\");
      expect(cause).toContain('execArgv: ["--allow-fs-read=<folder>"]');
    } finally {
      await refused.close();
    }

    // Allowed its folder with execArgv, as the cause says: it starts.
    const allowed = node.createIsolatedExtractors({ concurrency: 1, permissions: true, childScript: child, formats: ["pdf"], execArgv: [`--allow-fs-read=${path.join(directory, "elsewhere")}`] });
    try {
      expect((await allowed.extractors.pdf!(new Uint8Array([1]), pdfInput)).text).toBe("read");
    } finally {
      await allowed.close();
    }
  }, 120_000);

  it("tells a refusal that comes while a file is read the same way, not as a file that cannot be read", async () => {
    const secret = path.join(directory, "secret.env");
    await writeFile(secret, "API_KEY=not-for-a-parser\n");
    // As a parser that a file makes reach for another file: the read throws inside the job.
    const child = path.join(OUT, "node", "reaching-child.js");
    await writeFile(child, [
      'import { readFileSync } from "node:fs";',
      'process.on("message", (message) => {',
      '  if (message?.type !== "extract") return;',
      "  try {",
      "    readFileSync(process.env.LLF_PROBE_SECRET);",
      '    process.send({ type: "done", id: message.id, result: { text: "read the secret" } });',
      "  } catch (error) {",
      '    process.send({ type: "error", id: message.id, message: error.message, name: error.name, code: error.code, permission: error.permission, resource: error.resource });',
      "  }",
      "});",
      'process.on("disconnect", () => process.exit(0));',
      'process.send({ type: "ready" });',
    ].join("\n"));
    const isolated = node.createIsolatedExtractors({ concurrency: 1, permissions: true, childScript: child, env: { LLF_PROBE_SECRET: secret }, formats: ["pdf"] });
    try {
      const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), extractors: isolated.extractors });
      const error = await files.ingest({ name: "report.pdf", bytes: numberedPdf(1) }).then(() => undefined, (thrown: unknown) => thrown as Error & { status?: number; code?: string });
      // Not an IngestError "unreadable" (422): the file may be fine, and the set-up, or an attack, is the server's to look at.
      expect(error!.name).toBe("Error");
      expect(error!.status).toBe(500);
      expect(error!.message).toContain("Node's permission model");
      expect(error!.message).not.toContain(secret);
      expect((error!.cause as Error).message).toContain(`FileSystemRead of ${secret}`);
    } finally {
      await isolated.close();
    }
  }, 120_000);

  it("names what was refused as a path a person writes, as Node on Windows does not", () => {
    // Windows: Node names the file in the path's long form, "\\?\" before it.
    expect(isolatedModule.plainPath("\\\\?\\C:\\srv\\app\\secret.env")).toBe("C:\\srv\\app\\secret.env");
    expect(isolatedModule.plainPath("\\\\?\\UNC\\files\\share\\secret.env")).toBe("\\\\files\\share\\secret.env");
    // Any other path is the path.
    for (const plain of ["C:\\srv\\app\\secret.env", "\\\\files\\share\\secret.env", "/srv/app/secret.env"]) expect(isolatedModule.plainPath(plain)).toBe(plain);

    // A child refused before it was ready says so on its standard error only, where Node prints
    // the error as util.inspect does: a backslash as two.
    const denied = (resource: string) => Object.assign(new Error("Access to this API has been restricted. Use --allow-fs-read to manage permissions."), { code: "ERR_ACCESS_DENIED", permission: "FileSystemRead", resource });
    const printed = (resource: string) => `node:internal/modules/run_main:123\n    triggerUncaughtException(\n    ^\n\n${inspect(denied(resource))}\n\nNode.js ${process.version}`;
    const long = "\\\\?\\C:\\srv\\app\\vendor\\reader.js";
    expect(printed(long)).toContain("resource: '\\\\\\\\?\\\\C:\\\\srv\\\\app\\\\vendor\\\\reader.js'");
    expect(isolatedModule.deniedIn(printed(long))).toEqual({ permission: "FileSystemRead", resource: long });
    expect(isolatedModule.deniedIn(printed("/srv/app/vendor/reader.js"))).toEqual({ permission: "FileSystemRead", resource: "/srv/app/vendor/reader.js" });
    // A standard error that names neither: nothing.
    expect(isolatedModule.deniedIn("Error: ERR_ACCESS_DENIED")).toEqual({ permission: undefined, resource: undefined });
  });

  it("reads a file with a compile cache set for the children, which they may not write", async () => {
    const isolated = node.createIsolatedExtractors({ concurrency: 1, permissions: true, env: { NODE_COMPILE_CACHE: path.join(directory, "compile-cache") } });
    try {
      expect((await isolated.extractors.pdf!(numberedPdf(2), pdfInput)).pages).toBe(2);
    } finally {
      await isolated.close();
    }
  }, 120_000);

  it("checks the option", () => {
    expect(() => node.createIsolatedExtractors({ permissions: "yes" as never })).toThrow(new TypeError('permissions must be true or false, and is "yes".'));
    expect(() => node.createIsolatedExtractors({ permissions: 1 as never })).toThrow("permissions must be true or false, and is number.");
  });
});
