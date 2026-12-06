// NEW-removal-claim (0.10.0, found by 0.9.0's CI on Windows): FileDocumentStore removes a
// document's metadata by renaming it to a name of its own (`<id>.json.<8 hex>.tmp`), then removing
// that name, and counts the removal as its own only when that succeeds. On Windows two unlinks of
// one file at the same moment can both succeed, so two sweeps counted 26 of 25, and two deletes
// both said true. Here an unlink that found its file when it began, and is told it worked though
// another removed it meanwhile, stands for that. Since 0.99.9 (carried from 0.10.3): a claim whose
// unlink fails with something other than ENOENT counts only while its name is still there, as the
// last two tests check.
import fsp, { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, FileDocumentStore, type DocumentMeta } from "llm-large-files";
import { utf8 } from "llm-large-files/testing";

const directories: string[] = [];
const restores: Array<() => void> = [];
afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) restore();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function folder(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "llf-claim-"));
  directories.push(directory);
  return directory;
}

type Table = Record<"unlink" | "rename" | "lstat", (...args: unknown[]) => Promise<unknown>>;

/** Replaces a function of `node:fs/promises` for the test, as the store imports it. */
function replace(method: keyof Table, make: (real: Table[keyof Table]) => Table[keyof Table]): void {
  const table = fsp as unknown as Table;
  const real = table[method];
  table[method] = make(real);
  syncBuiltinESMExports();
  restores.push(() => {
    table[method] = real;
    syncBuiltinESMExports();
  });
}

/**
 * As on Windows, two unlinks of one file at once both succeed: an unlink that found the file when
 * it began is told it worked, though another unlink of that name removed it meanwhile. An unlink
 * of a name that was already gone when it began fails, on Windows too. (Two renames of one file
 * can both succeed on Windows, as CI showed: the first name of the claim is then gone before its
 * unlink begins. An unlink told it worked for any missing name gave both deletes true there.)
 *
 * And an unlink whose name a rename took away fails, on Windows too: it is told it worked only
 * when another unlink of the same name worked since it began. Until 2026-12 any name that was
 * there when the unlink began and gone when it ran was told so. On a Windows runner, where two
 * renames of one file do both succeed, that made this stand-in count a document twice that the
 * store had counted once (27 of 25, CI on `main`), in the moment between one call's look at its
 * name and the other call's rename.
 */
function unlinkAsWindows(): void {
  const lstat = fsp.lstat;
  /** How many unlinks of each name have worked. */
  const removed = new Map<string, number>();
  replace("unlink", (real) => async function (this: unknown, ...args: unknown[]) {
    const name = String(args[0]);
    const before = removed.get(name) ?? 0;
    const there = await lstat(name).then(() => true, () => false);
    try {
      const result = await real.apply(this, args);
      removed.set(name, (removed.get(name) ?? 0) + 1);
      return result;
    } catch (error) {
      if (there && (error as { code?: unknown }).code === "ENOENT" && (removed.get(name) ?? 0) > before) return undefined;
      throw error;
    }
  });
}

const CLAIM_NAME = /\.json\.[a-f0-9]{8}\.tmp$/;

/**
 * As on Windows, two renames of one file both succeed, when both opened it before either moved it:
 * the second moves the file again, a moment later, and the file keeps that name. `twice` counts them.
 */
function renameAsWindows(): { twice: () => number } {
  /** The claim that holds each metadata file. */
  const held = new Map<string, string>();
  let twice = 0;
  replace("rename", (real) => async function (this: unknown, ...args: unknown[]) {
    const [from, to] = args as [string, string];
    try {
      const result = await real.apply(this, args);
      if (CLAIM_NAME.test(to)) held.set(from, to);
      return result;
    } catch (error) {
      const first = held.get(from);
      if ((error as { code?: unknown }).code !== "ENOENT" || !first || !CLAIM_NAME.test(to)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await real.call(this, first, to);
      held.set(from, to);
      twice++;
      return undefined;
    }
  });
  return { twice: () => twice };
}

const DAY = 24 * 60 * 60 * 1000;
function metaOf(id: string, expiresAt: number): DocumentMeta {
  return {
    id, metaVersion: 1, name: `${id}.txt`, mimeType: "text/plain", format: "text", bytes: 5, textBytes: 5, characters: 5, lines: 1,
    estimatedTokens: 1, wrappedLines: 0, outline: [], createdAt: new Date(expiresAt - DAY).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
  };
}

describe("FileDocumentStore claims a removal before it counts it", () => {
  it("gives true to one of two deletes of one document at once, where unlinks both succeed", async () => {
    const directory = await folder();
    const store = new FileDocumentStore(directory);
    await store.put({ meta: metaOf("a", Date.now() + DAY), text: "alpha" });
    unlinkAsWindows();
    const results = await Promise.all([store.delete("a"), store.delete("a")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await readdir(directory)).toEqual([]);
  });

  it("gives two sweeps at once a total of the documents removed, where unlinks both succeed", async () => {
    const directory = await folder();
    const now = Date.now();
    const writer = new FileDocumentStore(directory);
    for (let index = 0; index < 25; index++) await writer.put({ meta: metaOf(`d${index}`, now - DAY), text: "alpha" });
    unlinkAsWindows();
    const lists = await Promise.all([new FileDocumentStore(directory).sweep(new Date(now)), new FileDocumentStore(directory).sweep(new Date(now))]);
    // Each document is told of once, by the sweep that removed it (since 0.99.18 a sweep gives the
    // metadata of what it removed, where it gave their number).
    expect(lists.flat().map((meta) => meta.id).sort()).toEqual(Array.from({ length: 25 }, (_, index) => `d${index}`).sort());
    expect(await readdir(directory)).toEqual([]);
  });

  // What a Windows runner did to the test above, made to happen each time: both sweeps rename a
  // document's metadata, the second a moment after the first looked at its own name, and the
  // first's unlink then finds nothing. The removal is the second's alone.
  it("gives two sweeps at once a total of the documents removed, where renames both succeed too", async () => {
    const directory = await folder();
    const now = Date.now();
    const writer = new FileDocumentStore(directory);
    for (let index = 0; index < 25; index++) await writer.put({ meta: metaOf(`d${index}`, now - DAY), text: "alpha" });
    const renames = renameAsWindows();
    // The unlink of a claim takes a moment, as on a busy runner: the other call's rename ends first.
    replace("unlink", (real) => async function (this: unknown, ...args: unknown[]) {
      if (CLAIM_NAME.test(String(args[0]))) await new Promise((resolve) => setTimeout(resolve, 30));
      return real.apply(this, args);
    });
    unlinkAsWindows();
    const lists = await Promise.all([new FileDocumentStore(directory).sweep(new Date(now)), new FileDocumentStore(directory).sweep(new Date(now))]);
    expect(renames.twice()).toBeGreaterThan(0);
    expect(lists.flat().map((meta) => meta.id).sort()).toEqual(Array.from({ length: 25 }, (_, index) => `d${index}`).sort());
    expect(await readdir(directory)).toEqual([]);
  });

  it("renames the metadata to a temporary name of its own, then removes that name", async () => {
    const directory = await folder();
    const store = new FileDocumentStore(directory);
    await store.put({ meta: metaOf("a", Date.now() + DAY), text: "alpha" });
    const renames: Array<[string, string]> = [];
    const unlinks: string[] = [];
    replace("rename", (real) => function (this: unknown, ...args: unknown[]) {
      renames.push([path.basename(String(args[0])), path.basename(String(args[1]))]);
      return real.apply(this, args);
    });
    replace("unlink", (real) => function (this: unknown, ...args: unknown[]) {
      unlinks.push(path.basename(String(args[0])));
      return real.apply(this, args);
    });
    expect(await store.delete("a")).toBe(true);
    expect(renames).toHaveLength(1);
    expect(renames[0]![0]).toBe("a.json");
    expect(renames[0]![1]).toMatch(/^a\.json\.[a-f0-9]{8}\.tmp$/);
    expect(unlinks[0]).toBe(renames[0]![1]);
    expect(unlinks).not.toContain("a.json");
    expect(await store.delete("a")).toBe(false);
  });

  it("counts a removal whose own name cannot be removed now: the document is gone, and the sweep removes the name once it is old", async () => {
    const directory = await folder();
    const store = new FileDocumentStore(directory);
    const files = createLargeFiles({ requireOwner: false, store });
    const meta = await files.ingest({ name: "notes.txt", bytes: utf8("one\ntwo\n") });
    replace("unlink", (real) => function (this: unknown, ...args: unknown[]) {
      if (/\.json\.[a-f0-9]{8}\.tmp$/.test(String(args[0]))) return Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO", syscall: "unlink" }));
      return real.apply(this, args);
    });
    expect(await files.delete(meta.id)).toBe(true);
    restores.pop()!();
    const left = await readdir(directory);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(new RegExp(`^${meta.id}\\.json\\.[a-f0-9]{8}\\.tmp$`));
    expect(await files.getMeta(meta.id)).toBeUndefined();
    expect(await files.delete(meta.id)).toBe(false);
    // A temporary file: removed by a sweep once it is orphanAgeMs old, and not counted. (Its age is
    // read from its change time too, which utimes cannot set back: the sweep's clock is moved on.)
    expect(await store.sweep(new Date())).toHaveLength(0);
    expect(await readdir(directory)).toHaveLength(1);
    expect(await store.sweep(new Date(Date.now() + 2 * 60 * 60 * 1000))).toHaveLength(0);
    expect(await readdir(directory)).toEqual([]);
  });

  it("leaves the claim of a delete under way to that delete, when a sweep on another server lists the folder meanwhile", async () => {
    const directory = await folder();
    const store = new FileDocumentStore(directory);
    await store.put({ meta: metaOf("a", Date.now() + DAY), text: "alpha" });
    // Written two hours ago, as its times say: a sweep takes such files for old. The rename keeps
    // that time, so a claim told its age only by it was removed as an old temporary file, and the
    // delete, which no longer found it, said false for a document it had removed.
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const entry of await readdir(directory)) await utimes(path.join(directory, entry), old, old);
    // utimes sets the change time as well: it is let age well past the margin below, so that only
    // the rename's change counts. Both are wide for Windows runners, whose clocks are coarse and
    // whose renames a scanner can slow.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const other = new FileDocumentStore(directory);
    let swept: number | undefined;
    replace("unlink", (real) => async function (this: unknown, ...args: unknown[]) {
      if (swept === undefined && /\.json\.[a-f0-9]{8}\.tmp$/.test(String(args[0]))) {
        // Between the rename of the metadata and the removal of the claim. The other server's clock
        // reads orphanAgeMs (an hour) later, less a margin: the rename of a moment ago is younger.
        swept = (await other.sweep(new Date(Date.now() + 60 * 60 * 1000 - 1500))).length;
      }
      return real.apply(this, args);
    });
    expect(await store.delete("a")).toBe(true);
    expect(swept).toBe(0);
    expect(await readdir(directory)).toEqual([]);
    expect(await store.getMeta("a")).toBeUndefined();
  }, 15_000);

  // About 2.7 s, and 4 s on a busy machine: the unlink is tried again after each of the pauses for
  // EPERM (2,630 ms in all) before the store looks at the name.
  it("does not count a removal whose claim another call renamed away, when the unlink of that name fails with EPERM, as on Windows", async () => {
    const directory = await folder();
    const store = new FileDocumentStore(directory);
    await store.put({ meta: metaOf("a", Date.now() + DAY), text: "alpha" });
    const CLAIM = /\.json\.[a-f0-9]{8}\.tmp$/;
    const theirs = path.join(directory, "a.json.0badc0de.tmp");
    // Two renames of one file both succeed on Windows, and the file keeps the last name: the other
    // call's. This call's claim name is then gone before its unlink begins.
    replace("rename", (real) => async function (this: unknown, ...args: unknown[]) {
      await real.apply(this, args);
      if (CLAIM.test(String(args[1])) && String(args[1]) !== theirs) await real.call(this, args[1], theirs);
    });
    // And the unlink of that name fails with something other than ENOENT.
    replace("unlink", (real) => async function (this: unknown, ...args: unknown[]) {
      try {
        return await real.apply(this, args);
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT" && CLAIM.test(String(args[0]))) throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM", syscall: "unlink" });
        throw error;
      }
    });
    expect(await store.delete("a")).toBe(false);
    expect(await readdir(directory)).toEqual(["a.json.0badc0de.tmp"]);
    expect(await store.getMeta("a")).toBeUndefined();
  }, 15_000);

  it("counts a removal whose own name cannot be removed nor looked at: it was renamed, so the document is gone", async () => {
    const directory = await folder();
    const store = new FileDocumentStore(directory);
    await store.put({ meta: metaOf("a", Date.now() + DAY), text: "alpha" });
    const CLAIM = /\.json\.[a-f0-9]{8}\.tmp$/;
    const eio = (call: string) => Object.assign(new Error(`EIO: i/o error, ${call}`), { code: "EIO", syscall: call });
    replace("unlink", (real) => function (this: unknown, ...args: unknown[]) {
      return CLAIM.test(String(args[0])) ? Promise.reject(eio("unlink")) : real.apply(this, args);
    });
    replace("lstat", (real) => function (this: unknown, ...args: unknown[]) {
      return CLAIM.test(String(args[0])) ? Promise.reject(eio("lstat")) : real.apply(this, args);
    });
    expect(await store.delete("a")).toBe(true);
    expect(await store.getMeta("a")).toBeUndefined();
  });
});
