// STORE-1 (0.99.18): `sweep` gives the metadata of the expired documents it removed, so that an
// application can delete the originals and the records it keeps of them. A read leaves an expired
// document for the sweep (it reads as missing), so each one is told of exactly once; and an
// expired document that is still kept never passes its files on to a document stored under its ID.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLargeFiles, FileDocumentStore, MemoryDocumentStore, type DocumentContext, type DocumentMeta, type DocumentStore } from "llm-large-files";

const utf8 = (text: string) => new TextEncoder().encode(text);
const MINUTE = 60_000;
const START = Date.parse("2026-06-01T00:00:00Z");

const folders: string[] = [];
async function folder(): Promise<string> {
  const made = await mkdtemp(path.join(tmpdir(), "llf-sweep-"));
  folders.push(made);
  return made;
}
afterEach(async () => {
  for (const made of folders.splice(0)) await rm(made, { recursive: true, force: true });
});

/** A clock a test moves, and both built-in stores on it. */
async function builtIn(): Promise<Array<[string, (now: () => Date) => DocumentStore]>> {
  const directory = await folder();
  return [
    ["MemoryDocumentStore", (now) => new MemoryDocumentStore({ now })],
    ["FileDocumentStore", (now) => new FileDocumentStore(directory, { now })],
  ];
}

describe("files.sweep(), since 0.99.18", () => {
  it("gives the metadata of each expired document it removed, as stored, the oldest first", async () => {
    for (const [name, make] of await builtIn()) {
      let clock = new Date(START);
      const now = () => clock;
      const files = createLargeFiles({ store: make(now), now, ttlMs: 10 * MINUTE });
      const first = await files.ingest({ name: "first.txt", bytes: utf8("one\n"), owner: "alice", scope: ["alice", "chat-1"], appData: { rowId: "41" } });
      clock = new Date(START + MINUTE);
      const second = await files.ingest({ name: "second.txt", bytes: utf8("two\n"), owner: "bob", scope: ["bob", "chat-7"] });
      clock = new Date(START + 6 * MINUTE);
      const live = await files.ingest({ name: "live.txt", bytes: utf8("three\n"), owner: "alice", scope: ["alice", "chat-1"] });

      // Nothing has expired: an empty list, not 0.
      expect(await files.sweep(), name).toEqual([]);

      clock = new Date(START + 12 * MINUTE);
      const removed = await files.sweep();
      // What an application needs to delete its own files and records: the ID, who and where, and its own data.
      expect(removed, name).toEqual([first, second]);
      expect(removed[0], name).toMatchObject({ id: first.id, owner: "alice", scope: ["alice", "chat-1"], name: "first.txt", appData: { rowId: "41" } });
      // Told of once: the next sweep has nothing of them.
      expect(await files.sweep(), name).toEqual([]);
      expect(await files.getMeta(live.id, { owner: "alice", scope: ["alice", "chat-1"] }), name).toBeDefined();
    }
  });

  it("sweeps one scope with a scope, and tells of its documents only", async () => {
    let clock = new Date(START);
    const now = () => clock;
    const files = createLargeFiles({ store: new MemoryDocumentStore({ now }), now, ttlMs: MINUTE });
    const mine = await files.ingest({ name: "a.txt", bytes: utf8("a\n"), owner: "alice", scope: ["alice", "chat-1"] });
    const other = await files.ingest({ name: "b.txt", bytes: utf8("b\n"), owner: "alice", scope: ["alice", "chat-2"] });
    clock = new Date(START + 2 * MINUTE);
    expect((await files.sweep({ scope: ["alice", "chat-1"] })).map((meta) => meta.id)).toEqual([mine.id]);
    expect((await files.sweep()).map((meta) => meta.id)).toEqual([other.id]);
  });

  it("tells of a document that was read after it expired: a read leaves it for the sweep", async () => {
    for (const [name, make] of await builtIn()) {
      let clock = new Date(START);
      const now = () => clock;
      const store = make(now);
      const files = createLargeFiles({ requireOwner: false, store, now, ttlMs: MINUTE, keepOriginals: ["text"] });
      const meta = await files.ingest({ name: "a.txt", bytes: utf8("alpha\n") });
      clock = new Date(START + 2 * MINUTE);
      // Missing for every reader, of the library and of the store.
      expect(await files.getMeta(meta.id), name).toBeUndefined();
      expect(await files.getOriginal(meta.id), name).toBeUndefined();
      expect(await files.delete(meta.id), name).toBe(false);
      expect(await store.get(meta.id), name).toBeUndefined();
      expect(await store.getMeta(meta.id), name).toBeUndefined();
      expect(await store.getOriginal!(meta.id), name).toBeUndefined();
      expect(await files.list(), name).toEqual([]);
      // Before 0.99.18 the first of those reads removed it, and the sweep had nothing to tell.
      expect(await files.sweep(), name).toEqual([meta]);
    }
  });

  it("gives an empty list for a store without sweep", async () => {
    const inner = new MemoryDocumentStore();
    const store: DocumentStore = {
      put: (document, context) => inner.put(document, context),
      get: (id, context) => inner.get(id, context),
      getMeta: (id, context) => inner.getMeta(id, context),
      delete: (id, context) => inner.delete(id, context),
    };
    expect(await createLargeFiles({ requireOwner: false, store }).sweep()).toEqual([]);
  });

  it("refuses a store whose sweep still returns how many it removed, and says what to return", async () => {
    class StoreOf09917 extends MemoryDocumentStore {
      // As a store of 0.99.17 wrote it. (The cast: its type no longer compiles.)
      override async sweep(now?: Date, context?: DocumentContext): Promise<DocumentMeta[]> {
        return (await super.sweep(now, context)).length as unknown as DocumentMeta[];
      }
    }
    let clock = new Date(START);
    const now = () => clock;
    const files = createLargeFiles({ requireOwner: false, store: new StoreOf09917({ now }), now, ttlMs: MINUTE });
    await files.ingest({ name: "a.txt", bytes: utf8("a\n") });
    clock = new Date(START + 2 * MINUTE);
    const thrown = await files.sweep().catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe("The store's sweep() must resolve to the metadata of the documents it removed (DocumentMeta[]) since 0.99.18, and resolved to the number 1. The store has swept; return the metadata of each expired document it removes, or [] when it removes none.");

    for (const [value, told] of [[undefined, "undefined"], [null, "null"], [{ removed: 1 }, "object"]] as const) {
      const odd: DocumentStore = Object.assign(new MemoryDocumentStore(), { sweep: async () => value as unknown as DocumentMeta[] });
      await expect(createLargeFiles({ requireOwner: false, store: odd }).sweep()).rejects.toThrow(`and resolved to ${told}.`);
    }
  });

  it("reads the list of a store of your own as it reads its metadata: null fields left out, and what is no metadata left out", async () => {
    const one = { id: "upload-1", owner: null, scope: null, name: "a.txt", createdAt: "2026-06-01T00:00:00.000Z", expiresAt: "2026-06-01T00:10:00.000Z" };
    const two = { id: "upload-0", owner: "alice", scope: ["alice", "c1"], name: "b.txt", createdAt: "2026-05-31T00:00:00.000Z", expiresAt: "2026-06-01T00:10:00.000Z" };
    const store: DocumentStore = Object.assign(new MemoryDocumentStore(), {
      // As a database gives them: in its own order, a field that was left out as null, and a row that is none.
      sweep: async () => [one, null, "upload-9", { name: "no id" }, two] as unknown as DocumentMeta[],
    });
    const removed = await createLargeFiles({ requireOwner: false, store }).sweep();
    expect(removed.map((meta) => meta.id)).toEqual(["upload-0", "upload-1"]);
    expect("owner" in removed[1]! || "scope" in removed[1]!).toBe(false);
    expect(removed[0]).toMatchObject({ owner: "alice", scope: ["alice", "c1"] });
  });
});

describe("an expired document that a read left in the store, since 0.99.18", () => {
  it("never passes its original or its index on to a document stored under its ID", async () => {
    for (const [name, make] of await builtIn()) {
      let clock = new Date(START);
      const now = () => clock;
      const store = make(now);
      const keeping = createLargeFiles({ requireOwner: false, store, now, ttlMs: MINUTE, keepOriginals: ["text"] });
      await keeping.ingest({ id: "upload-1", name: "old.txt", bytes: utf8("the old file\n") });
      expect(await store.getOriginal!("upload-1"), name).toEqual(utf8("the old file\n"));

      // It expires, is read (which removes nothing), and the application uses its ID again, for a
      // document that keeps no original.
      clock = new Date(START + 2 * MINUTE);
      expect(await keeping.getMeta("upload-1"), name).toBeUndefined();
      const plain = createLargeFiles({ requireOwner: false, store, now, ttlMs: MINUTE });
      const next = await plain.ingest({ id: "upload-1", name: "new.txt", bytes: utf8("the new file\n") });
      expect((await store.get("upload-1"))?.text, name).toBe("the new file\n");
      expect(await store.getOriginal!("upload-1"), name).toBeUndefined();
      expect(await plain.getOriginal("upload-1"), name).toBeUndefined();

      // The old document is not told of: its ID names the new one, which is told of when it expires.
      expect(await plain.sweep(), name).toEqual([]);
      clock = new Date(START + 4 * MINUTE);
      expect(await plain.sweep(), name).toEqual([next]);
    }
  });

  it("leaves nothing of it on the volume once a document is stored under its ID", async () => {
    const directory = await folder();
    let clock = new Date(START);
    const now = () => clock;
    const store = new FileDocumentStore(directory, { now });
    const files = createLargeFiles({ requireOwner: false, store, now, ttlMs: MINUTE, keepOriginals: ["text"] });
    const old = await files.ingest({ id: "upload-1", name: "old.txt", bytes: utf8("the old file\n") });
    expect((await readdir(directory)).sort()).toEqual(["upload-1.bin", "upload-1.idx", "upload-1.json", "upload-1.txt"]);
    clock = new Date(START + 2 * MINUTE);
    // A put alone, as a store is used directly: the expired document's original and index go with it.
    await store.put({ meta: { ...old, name: "new.txt", createdAt: clock.toISOString(), expiresAt: new Date(START + 10 * MINUTE).toISOString() }, text: "the new file\n" });
    expect((await readdir(directory)).sort()).toEqual(["upload-1.json", "upload-1.txt"]);
    expect(await store.getOriginal("upload-1")).toBeUndefined();
    expect(await store.getIndex("upload-1")).toBeUndefined();
  });
});
