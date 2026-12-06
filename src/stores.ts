import { createHash, randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DocumentScopeError } from "./errors.js";
import { Limiter } from "./limiter.js";
import { checkScope, MAX_SCOPE_SEGMENTS, sameScope, scopeKey } from "./scope.js";
import type { DocumentContext, DocumentMeta, DocumentScope, DocumentStore, MetaPatch, StoredDocument } from "./types.js";

/** The shape of the document IDs the library makes: "doc_" and 32 hex digits. */
export const DOCUMENT_ID_PATTERN = /^doc_[a-f0-9]{32}$/;

/**
 * The shape of a document ID an application may choose (`IngestInput.id`): lowercase letters,
 * digits, "_" and "-", up to 64 characters, starting with a letter or a digit, and not a name
 * Windows keeps for a device (`con`, `prn`, `aux`, `nul`, `com0`-`com9`, `lpt0`-`lpt9`), which
 * cannot name a file there. The IDs the library makes have it too. New in 0.9.0.
 */
export const APP_DOCUMENT_ID_PATTERN = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * The version of `DocumentMeta` this package writes (`metaVersion`), and the highest it reads.
 * New in 0.9.0: metadata without a version is that of an earlier version, and is read as before.
 * A version that raises it still reads the metadata of the version before (H7, since 0.99.9). It is
 * raised only when a reader of this version would misread the new shape: a field removed, renamed
 * or retyped, given a new meaning, or added where an older reader must not ignore it. An optional
 * field older readers can ignore raises nothing (CONTRIBUTING.md, "Stored shapes").
 */
export const DOCUMENT_META_VERSION = 1;

function expired(meta: DocumentMeta, now = new Date()): boolean {
  return Date.parse(meta.expiresAt) <= now.getTime();
}

/**
 * Whether `meta` is the document `patch` names: its `createdAt`, owner and scope (null and absent
 * are none). A document stored again under the ID since, or by another owner, is not.
 */
function patchedOne(meta: DocumentMeta, patch: MetaPatch): boolean {
  if (meta.createdAt !== patch.createdAt || (meta.owner ?? undefined) !== (patch.owner ?? undefined)) return false;
  const theirs: unknown = meta.scope ?? undefined;
  const mine = patch.scope ?? undefined;
  return theirs === undefined ? mine === undefined : Array.isArray(theirs) && sameScope(theirs as string[], mine);
}

/**
 * The metadata with the fields of `patch` applied (`DocumentStore.patchMeta`): the later expiry,
 * and `appData` replaced or removed. A copy.
 */
function patched(meta: DocumentMeta, patch: MetaPatch): DocumentMeta {
  const next = structuredClone(meta);
  if (patch.expiresAt !== undefined && Date.parse(patch.expiresAt) > Date.parse(next.expiresAt)) next.expiresAt = patch.expiresAt;
  if (patch.appData === null) delete next.appData;
  else if (patch.appData !== undefined) next.appData = structuredClone(patch.appData);
  return next;
}

/** The documents of one scope in a `MemoryDocumentStore`, and the scope as it was given. */
type Shelf = { scope: DocumentScope | undefined; documents: Map<string, StoredDocument>; originals: Map<string, Uint8Array> };

/**
 * Keeps documents in process memory. Good for tests and single-process demos.
 *
 * The documents of each scope (`DocumentContext.scope`) are kept apart: one ID in two scopes is two
 * documents. Calls without a scope share the documents of no scope, as every call did before 0.9.0.
 *
 * An expired document reads as missing and stays in memory until `sweep` removes it and gives its
 * metadata back, or until `delete`, or until a document is stored under its ID again. Since
 * 0.99.18: before, a read of it removed it, and no sweep could tell of it.
 */
export class MemoryDocumentStore implements DocumentStore {
  /** The documents of no scope, by ID, as all documents were kept before 0.9.0. */
  private readonly documents = new Map<string, StoredDocument>();
  /** The original files of the documents of no scope. */
  private readonly originals = new Map<string, Uint8Array>();
  readonly #unscoped: Shelf = { scope: undefined, documents: this.documents, originals: this.originals };
  /** The documents of each scope, by the key of the scope (`scopeKey`). */
  readonly #scoped = new Map<string, Shelf>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** The documents of the scope of `context`. Those of a scope that has none yet are made when `create` asks for them. */
  #shelf(context: DocumentContext | undefined, create: true): Shelf;
  #shelf(context: DocumentContext | undefined, create?: false): Shelf | undefined;
  #shelf(context: DocumentContext | undefined, create = false): Shelf | undefined {
    const scope = checkScope(context?.scope);
    if (scope === undefined) return this.#unscoped;
    const key = scopeKey(scope);
    let shelf = this.#scoped.get(key);
    if (!shelf && create) {
      shelf = { scope, documents: new Map(), originals: new Map() };
      this.#scoped.set(key, shelf);
    }
    return shelf;
  }

  // The metadata is copied on the way in and on the way out, as a store that writes it somewhere
  // does: an app that changes the metadata it was handed (deletes its owner before sending it to a
  // browser) must not change the document's owner or expiry.
  async put(document: StoredDocument, context?: DocumentContext): Promise<void> {
    const shelf = this.#shelf(context, true);
    this.#clearExpired(shelf, document.meta.id);
    shelf.documents.set(document.meta.id, { meta: structuredClone(document.meta), text: document.text });
  }

  /**
   * Takes away an expired document that is still kept under `id`, before a new one is written
   * there (0.99.18): a read no longer removes it, and its original must not become the new
   * document's. No sweep tells of it: the ID names the new document now.
   */
  #clearExpired(shelf: Shelf, id: string): void {
    const kept = shelf.documents.get(id);
    if (!kept || !expired(kept.meta, this.now())) return;
    shelf.documents.delete(id);
    shelf.originals.delete(id);
  }

  async get(id: string, context?: DocumentContext): Promise<StoredDocument | undefined> {
    const document = this.#shelf(context)?.documents.get(id);
    // Expired is missing. It is not removed here (since 0.99.18): `sweep` removes it, and tells of it.
    if (!document || expired(document.meta, this.now())) return undefined;
    return { meta: structuredClone(document.meta), text: document.text };
  }

  async getMeta(id: string, context?: DocumentContext): Promise<DocumentMeta | undefined> {
    return (await this.get(id, context))?.meta;
  }

  async delete(id: string, context?: DocumentContext): Promise<boolean> {
    const shelf = this.#shelf(context);
    if (!shelf) return false;
    shelf.originals.delete(id);
    const existed = shelf.documents.delete(id);
    // A scope with nothing left takes no memory: one for each chat would add up.
    if (shelf !== this.#unscoped && shelf.documents.size === 0 && shelf.originals.size === 0) this.#scoped.delete(scopeKey(shelf.scope));
    return existed;
  }

  /**
   * Removes expired documents, those of the scope of `context`, or those of every scope when it
   * has none, and gives the metadata of each one it removed (since 0.99.18: it gave their number).
   */
  async sweep(now = this.now(), context?: DocumentContext): Promise<DocumentMeta[]> {
    const shelves = context?.scope === undefined ? [this.#unscoped, ...this.#scoped.values()] : [this.#shelf(context)];
    const removed: DocumentMeta[] = [];
    for (const shelf of shelves) {
      if (!shelf) continue;
      for (const [id, document] of shelf.documents) {
        if (!expired(document.meta, now)) continue;
        const meta = structuredClone(document.meta);
        if (await this.delete(id, shelf.scope === undefined ? undefined : { scope: shelf.scope })) removed.push(meta);
      }
    }
    return removed;
  }

  /** The metadata of the documents of the scope of `context`, or of no scope when it has none, expired ones left out. New in 0.10.2. */
  async list(context?: DocumentContext): Promise<DocumentMeta[]> {
    const shelf = this.#shelf(context);
    if (!shelf) return [];
    const now = this.now();
    return [...shelf.documents.values()].filter((document) => !expired(document.meta, now)).map((document) => structuredClone(document.meta));
  }

  /** Changes the fields of `patch` in the metadata of the document of that `createdAt`, and keeps its text. New in 0.10.2. */
  async patchMeta(id: string, patch: MetaPatch, context?: DocumentContext): Promise<DocumentMeta | undefined> {
    const document = this.#shelf(context)?.documents.get(id);
    if (!document || expired(document.meta, this.now()) || !patchedOne(document.meta, patch)) return undefined;
    document.meta = patched(document.meta, patch);
    return structuredClone(document.meta);
  }

  async putOriginal(id: string, bytes: Uint8Array, context?: DocumentContext): Promise<void> {
    const shelf = this.#shelf(context, true);
    this.#clearExpired(shelf, id);
    // A copy: the caller may reuse its buffer after the upload.
    shelf.originals.set(id, bytes.slice());
  }

  async getOriginal(id: string, context?: DocumentContext): Promise<Uint8Array | undefined> {
    // A copy too, new in 0.9.0: a caller that changed the bytes it was handed changed the stored file.
    return await this.get(id, context) ? this.#shelf(context)?.originals.get(id)?.slice() : undefined;
  }
}

/**
 * The files of a document, and the temporary files written on the way to them. Since 0.9.0 the ID
 * may be an application's (`APP_DOCUMENT_ID_PATTERN`), which the IDs the library makes fit too.
 */
const FILE_NAME = /^([a-z0-9][a-z0-9_-]{0,63})\.(json|txt|bin|idx)(\.[a-f0-9]{8}\.tmp)?$/;

/**
 * Names Windows keeps for devices, with or without an extension: `con.json` is the console, not a
 * file. Refused as scope segments and as file names, since a volume may be shared with Windows.
 */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/** A name of one folder of a scope (`isSafeScopeSegment`): the shape of an application's document ID. */
const SAFE_SEGMENT = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A name of the store's own folder in each scope's folder (`scopes.folder`). */
const FOLDER_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Errors a rename or a removal can meet on Windows while another process (a reader, an antivirus
 * scanner) has the file open for a moment. Tried again after each of these pauses, as graceful-fs
 * does: ten more tries, and 2,630 ms of pauses in all, so about 2.6 seconds.
 */
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_PAUSES_MS = [10, 20, 40, 80, 160, 320, 500, 500, 500, 500];

const code = (error: unknown) => (error as { code?: unknown } | null)?.code;
/** There is no such file. Every other failure (a volume that does not answer, too many open files) says nothing about the file. */
const missing = (error: unknown) => code(error) === "ENOENT";
/** There is no such file or folder, or a part of its path is a file. */
const absent = (error: unknown) => code(error) === "ENOENT" || code(error) === "ENOTDIR";
/** The file is a link, which a read does not follow (READ_FLAGS): Linux and macOS say ELOOP, FreeBSD EMLINK. */
const linked = (error: unknown) => code(error) === "ELOOP" || code(error) === "EMLINK";

/**
 * How a document's file is opened for reading: without following a link at its name, where the
 * platform can (`O_NOFOLLOW`; Windows has none). Folders are checked by their real path instead.
 */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/** The refusal of a folder of a scope that is a link, or under one. */
const LINKED_FOLDER = "The folder of the scope is a link, or inside one: this store follows no folder links below its directory.";

/**
 * How long a read takes a folder of a scope that passed its check as still checked, and how many
 * such folders a store remembers. Writes, deletes and removals always check again.
 */
const CHECK_KEPT_MS = 1_000;
const CHECKS_KEPT = 4_096;

/**
 * Whether `value` can name a folder of a scope in a `FileDocumentStore` with `scopes`: lowercase
 * letters, digits, "_" and "-", 1 to 64 characters, starting with a letter or a digit, and not a
 * name Windows keeps for a device (`con`, `prn`, `aux`, `nul`, `com0`-`com9`, `lpt0`-`lpt9`). Lower
 * case only, because SMB and Azure Files ignore case: `Alice` and `alice` would be one folder. Use
 * `hashedScopeSegment` for an ID that does not pass. New in 0.9.0.
 */
export function isSafeScopeSegment(value: string): boolean {
  return typeof value === "string" && SAFE_SEGMENT.test(value) && !DEVICE_NAME.test(value);
}

/**
 * A segment that `isSafeScopeSegment` accepts, made from any string: "h" and the first 40 hex
 * digits of its SHA-256. For user or chat IDs in mixed case, or in Hebrew. The same value always
 * gives the same segment, and two values almost surely two. Use it for every value of that level of
 * the scope, not only for those that would not pass, and pass the result as the scope's segment:
 * the store never hashes on its own. New in 0.9.0.
 */
export function hashedScopeSegment(value: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("hashedScopeSegment needs a string that is not empty.");
  return `h${createHash("sha256").update(value, "utf8").digest("hex").slice(0, 40)}`;
}

/** An ID that may become a file name: an application's ID shape, and not a device name. */
const fileId = (id: unknown): id is string => typeof id === "string" && APP_DOCUMENT_ID_PATTERN.test(id) && !DEVICE_NAME.test(id);

/** Metadata as it was written, or undefined for text that is not that: cut short, or damaged. */
function parseMeta(raw: string): DocumentMeta | undefined {
  try {
    const meta = JSON.parse(raw) as DocumentMeta | null;
    return meta !== null && typeof meta === "object" && typeof meta.expiresAt === "string" ? meta : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `task`, and again after each pause of RETRY_PAUSES_MS while it fails with a code of RETRY_CODES. */
async function retried<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= RETRY_PAUSES_MS.length || !RETRY_CODES.has(code(error) as string)) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSES_MS[attempt]));
    }
  }
}

/**
 * Removes a file, trying again as a rename is (Node's own `rm` retries neither `EACCES` nor a file
 * without `recursive`). True when it was there, false when it was not.
 */
async function removeFile(file: string): Promise<boolean> {
  try {
    await retried(() => unlink(file));
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** A temporary name of the store for `target`: `<name>.<8 hex>.tmp`, which `sweep` removes once it is old. */
const temporaryOf = (target: string) => `${target}.${randomUUID().slice(0, 8)}.tmp`;

/**
 * A text longer than this, in UTF-16 units, is written a slice of this many at a time, so that no
 * one turn of the event loop encodes it all: a text of 97.5 MB, encoded at once, held the thread
 * for a second. New in 0.10.0.
 */
export const WRITE_SLICE_CHARACTERS = 1024 * 1024;

/**
 * Writes `text` to `file`, new, in UTF-8: in slices of `WRITE_SLICE_CHARACTERS`, each cut before a
 * high surrogate rather than after it, so that no character is cut in two and the bytes are those
 * of the whole text encoded at once.
 */
async function writeSlices(file: string, text: string, mode: number): Promise<void> {
  const handle = await open(file, "w", mode);
  try {
    for (let at = 0; at < text.length;) {
      let end = Math.min(at + WRITE_SLICE_CHARACTERS, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      const bytes = Buffer.from(text.slice(at, end), "utf8");
      for (let written = 0; written < bytes.byteLength;) {
        const { bytesWritten } = await handle.write(bytes, written, bytes.byteLength - written);
        if (bytesWritten <= 0) throw Object.assign(new Error("The text could not be written."), { code: "EIO", syscall: "write" });
        written += bytesWritten;
      }
      at = end;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Writes a file whole or not at all, as other processes see it: to a temporary name first, then
 * renamed. A server reading a shared volume never sees half of a file another server is writing.
 * The temporary file is made with `mode`, and the rename keeps it. A text longer than
 * `WRITE_SLICE_CHARACTERS` is written in slices (0.10.0).
 */
async function writeWhole(target: string, data: string | Uint8Array, mode: number): Promise<void> {
  const temporary = temporaryOf(target);
  try {
    if (typeof data === "string" && data.length > WRITE_SLICE_CHARACTERS) await writeSlices(temporary, data, mode);
    else await writeFile(temporary, data, { mode });
    await retried(() => rename(temporary, target));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The files of a document in `folder`. */
function filesOf(folder: string, id: string): { text: string; meta: string; original: string; index: string } {
  const file = (extension: string) => path.join(folder, `${id}.${extension}`);
  return { text: file("txt"), meta: file("json"), original: file("bin"), index: file("idx") };
}

/** Where the documents of a scope go, when the store keeps each scope in a folder of its own. New in 0.9.0. */
export type FileDocumentScopes = {
  /**
   * How many segments every scope has, from 1 to 8: 2 for `[userId, chatId]`. A scope of another
   * length is a `DocumentScopeError` of code "scope_invalid".
   */
  depth: number;
  /**
   * The folder of the store in the folder of each scope: `<directory>/<scope...>/<folder>/<id>.json`.
   * Defaults to ".llm-large-files". "" puts the files in the scope's folder itself, beside files of
   * the application's own. The names `<id>.json`, `.txt`, `.idx` and `.bin`, and their temporary
   * files, are then the store's for every ID it is given: keep files of your own in a subfolder.
   */
  folder?: string;
  /**
   * Whether a write makes the folders of a scope that has none. Defaults to false: the folders of a
   * scope are the application's, and the store only makes its own `folder` in them. A write into a
   * scope whose folder is gone (the chat was deleted) is then a `DocumentScopeError` of code
   * "scope_missing", and the folder is not made again. With true, they are made one level at a time,
   * each checked to be a folder and not a link before the next is made in it.
   */
  createScopeFolders?: boolean;
  /**
   * What a call without a scope does. "refuse", the default: it throws a `DocumentScopeError` of
   * code "scope_required". "root": it uses the files directly in the directory, as a store without
   * `scopes` does, to keep reading documents written there before.
   */
  unscoped?: "refuse" | "root";
};

/** The options of a `FileDocumentStore`. */
export type FileDocumentStoreOptions = {
  /** The clock that decides expiry, and the default `now` of `sweep`. Defaults to `() => new Date()`. */
  now?: () => Date;
  /**
   * `sweep` removes files that belong to no document (an upload that failed, a server that
   * stopped while writing) once they are this old. Younger ones may be an upload in progress,
   * on this server or another one. Defaults to one hour.
   */
  orphanAgeMs?: number;
  /** Keep the documents of each scope in a folder of their own. Without it, every document is in `directory`. New in 0.9.0. */
  scopes?: FileDocumentScopes;
  /** The mode of every file the store writes, minus the umask of the process. Defaults to 0o600. New in 0.9.0. */
  fileMode?: number;
  /** The mode of every folder the store makes, minus the umask of the process. Defaults to 0o700. New in 0.9.0. */
  directoryMode?: number;
  /** How many reads of metadata, listings and checks of a file's age `sweep` runs at once. Defaults to 16. New in 0.9.0. */
  sweepConcurrency?: number;
};

/** A folder of documents: the store's directory, or the folder of a scope. */
type Place = {
  folder: string;
  /**
   * Whether files of the application may sit in the folder too: the directory without scopes, or
   * the folder of a scope with `folder: ""`. There, a file of no document is removed by `sweep` only
   * when its name is an ID the library makes, or a temporary file: `notes.txt` may be the
   * application's, not the text of a document "notes".
   */
  shared: boolean;
  /** Whether the folder is a scope's, which a write must not make again (`createScopeFolders`). */
  scoped: boolean;
};

/** Runs file system calls of one sweep, at most `concurrency` at once. */
type Pool = <T>(task: () => Promise<T>) => Promise<T>;

function checkMode(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > 0o777) throw new TypeError(`${name} must be a file mode from 0 to 0o777, such as 0o640.`);
  return value;
}

/**
 * Keeps each document as `<id>.txt` plus `<id>.json` in one directory, so files survive a
 * server restart, its line index as `<id>.idx`, and its original file as `<id>.bin` when one is
 * kept. Only IDs matching APP_DOCUMENT_ID_PATTERN (which leaves out names Windows keeps for
 * devices) ever reach the file system. Those names, for every ID it is given, are the store's: keep
 * files of your own in a subfolder. A read does not follow a link at a file name, except on Windows.
 *
 * With `scopes`, the documents of each scope are kept in a folder of their own:
 * `<directory>/<userId>/<chatId>/.llm-large-files/<id>.json`. New in 0.9.0.
 *
 * Several servers may share the directory (a network volume): every file is written whole under
 * a temporary name and then renamed, a tool call reads only the lines it needs (`readTextRange`),
 * and `sweep` never removes the files of an upload that is still being written.
 */
export class FileDocumentStore implements DocumentStore {
  private readonly now: () => Date;
  private readonly orphanAgeMs: number;
  readonly #scopes: Required<FileDocumentScopes> | undefined;
  readonly #fileMode: number;
  readonly #directoryMode: number;
  readonly #sweepConcurrency: number;
  /** The directory, with links resolved, once it was found. */
  #realDirectory: Promise<string> | undefined;
  /** The folders of scopes that passed `#checkReal`, and when (`Date.now()`), the oldest first. */
  readonly #checked = new Map<string, number>();

  constructor(private readonly directory: string, options: FileDocumentStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.orphanAgeMs = options.orphanAgeMs ?? 60 * 60 * 1000;
    this.#fileMode = checkMode("fileMode", options.fileMode, 0o600);
    this.#directoryMode = checkMode("directoryMode", options.directoryMode, 0o700);
    const concurrency = options.sweepConcurrency ?? 16;
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError("sweepConcurrency must be a whole number of 1 or more.");
    this.#sweepConcurrency = concurrency;
    const scopes = options.scopes;
    if (scopes === undefined) {
      this.#scopes = undefined;
      return;
    }
    if (!Number.isInteger(scopes.depth) || scopes.depth < 1 || scopes.depth > MAX_SCOPE_SEGMENTS) {
      throw new TypeError(`scopes.depth must be a whole number from 1 to ${MAX_SCOPE_SEGMENTS}.`);
    }
    const folder = scopes.folder ?? ".llm-large-files";
    if (folder !== "" && (!FOLDER_NAME.test(folder) || folder === "." || folder === "..")) {
      throw new TypeError('scopes.folder must be "" or the name of one folder: letters, digits, ".", "_" and "-", such as ".llm-large-files".');
    }
    const unscoped = scopes.unscoped ?? "refuse";
    if (unscoped !== "refuse" && unscoped !== "root") throw new TypeError('scopes.unscoped must be "refuse" or "root".');
    this.#scopes = { depth: scopes.depth, folder, createScopeFolders: scopes.createScopeFolders === true, unscoped };
  }

  /** The scope of a call, checked against the rules of this store, or undefined for none. */
  #scopeOf(context: DocumentContext | undefined): DocumentScope | undefined {
    const scope = checkScope(context?.scope);
    if (scope === undefined || this.#scopes === undefined) return scope;
    if (scope.length !== this.#scopes.depth) {
      throw new DocumentScopeError("scope_invalid", `This store keeps scopes of ${this.#scopes.depth} segments (scopes.depth); the scope has ${scope.length}.`);
    }
    scope.forEach((segment, index) => {
      if (!isSafeScopeSegment(segment)) {
        throw new DocumentScopeError("scope_invalid", `scope segment ${index + 1} cannot name a folder: use lowercase letters, digits, "_" and "-", up to 64 characters, and no name Windows keeps for a device (isSafeScopeSegment), or hashedScopeSegment(value).`);
      }
    });
    return scope;
  }

  /** The directory itself: that of a store without scopes, or of a call without a scope under `unscoped: "root"`. */
  #root(): Place {
    if (this.#scopes && this.#scopes.unscoped !== "root") throw new DocumentScopeError("scope_required");
    return { folder: this.directory, shared: true, scoped: false };
  }

  /** The folder of a scope, and that of the store in it. */
  #folders(scope: DocumentScope): { scope: string; documents: string } {
    const scopeFolder = path.join(this.directory, ...scope);
    return { scope: scopeFolder, documents: this.#scopes!.folder ? path.join(scopeFolder, this.#scopes!.folder) : scopeFolder };
  }

  /**
   * Checks that `folder` is where its path says, with no link on the way below the directory, and
   * so inside the directory. Throws its error when it is not there. A folder that passes is
   * remembered for CHECK_KEPT_MS, for reads (`#find`); one that fails is forgotten.
   */
  async #checkReal(folder: string): Promise<void> {
    try {
      const real = await realpath(folder);
      this.#realDirectory ??= realpath(this.directory);
      let directory: string;
      try {
        directory = await this.#realDirectory;
      } catch (error) {
        this.#realDirectory = undefined;
        throw error;
      }
      if (real !== path.join(directory, path.relative(this.directory, folder))) throw new DocumentScopeError("scope_invalid", LINKED_FOLDER);
    } catch (error) {
      this.#checked.delete(folder);
      throw error;
    }
    this.#checked.delete(folder);
    this.#checked.set(folder, Date.now());
    if (this.#checked.size > CHECKS_KEPT) this.#checked.delete(this.#checked.keys().next().value!);
  }

  /** Whether `folder` passed `#checkReal` less than CHECK_KEPT_MS ago. A clock set back counts as not. */
  #checkedRecently(folder: string): boolean {
    const at = this.#checked.get(folder);
    if (at === undefined) return false;
    const age = Date.now() - at;
    if (age >= 0 && age < CHECK_KEPT_MS) return true;
    this.#checked.delete(folder);
    return false;
  }

  /**
   * Whether a read's error means that the file is not there to read: missing, or a link, which is
   * not followed. A file that is missing makes the next call check its folder again.
   */
  #unreadable(place: Place, error: unknown): boolean {
    if (absent(error)) {
      if (place.scoped) this.#checked.delete(place.folder);
      return true;
    }
    return linked(error);
  }

  /**
   * The folder of the documents of a call, or undefined when it is not there, and so neither are
   * they. A read (`fresh` false) takes a folder checked less than CHECK_KEPT_MS ago as it was; a
   * delete or a sweep checks it again.
   */
  async #find(context: DocumentContext | undefined, fresh = false): Promise<Place | undefined> {
    if (!this.#scopes) return { folder: this.directory, shared: true, scoped: false };
    const scope = this.#scopeOf(context);
    if (scope === undefined) return this.#root();
    const folders = this.#folders(scope);
    if (fresh || !this.#checkedRecently(folders.documents)) {
      try {
        await this.#checkReal(folders.documents);
      } catch (error) {
        if (absent(error)) return undefined;
        throw error;
      }
    }
    return { folder: folders.documents, shared: this.#scopes.folder === "", scoped: true };
  }

  /**
   * Makes the folders of a scope (`createScopeFolders`) one level at a time. Each is made, or found,
   * as a folder and not a link before the next is made in it, so nothing is made where a link
   * points. A file where a folder should be stops it: the check that follows finds the scope missing.
   */
  async #makeScopeFolders(scope: DocumentScope): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: this.#directoryMode });
    let level = this.directory;
    for (const segment of scope) {
      level = path.join(level, segment);
      await mkdir(level, { mode: this.#directoryMode }).catch((error: unknown) => {
        if (code(error) !== "EEXIST") throw error;
      });
      const info = await lstat(level);
      if (info.isSymbolicLink()) throw new DocumentScopeError("scope_invalid", LINKED_FOLDER);
      if (!info.isDirectory()) return;
    }
  }

  /** The folder of the documents of a call, made when it is not there yet. */
  async #make(context: DocumentContext | undefined): Promise<Place> {
    const scope = this.#scopes ? this.#scopeOf(context) : undefined;
    if (scope === undefined) {
      const place = this.#scopes ? this.#root() : { folder: this.directory, shared: true, scoped: false };
      await mkdir(this.directory, { recursive: true, mode: this.#directoryMode });
      return place;
    }
    const scopes = this.#scopes!;
    const folders = this.#folders(scope);
    const place = { folder: folders.documents, shared: scopes.folder === "", scoped: true };
    try {
      await this.#checkReal(folders.documents);
      return place;
    } catch (error) {
      if (!absent(error)) throw error;
    }
    try {
      // Made only when asked to: the application may have removed the folder of a chat it deleted.
      if (scopes.createScopeFolders) await this.#makeScopeFolders(scope);
      await this.#checkReal(folders.scope);
      if (folders.documents !== folders.scope) {
        // Not recursive: if the scope's folder went in the meantime, it is not made again.
        await mkdir(folders.documents, { mode: this.#directoryMode }).catch((error: unknown) => {
          if (code(error) !== "EEXIST") throw error;
        });
        await this.#checkReal(folders.documents);
      }
    } catch (error) {
      if (absent(error)) throw new DocumentScopeError("scope_missing", undefined, { cause: error });
      throw error;
    }
    return place;
  }

  /** Writes one file of a document whole. A scope's folder that went while it was written is "scope_missing". */
  async #write(place: Place, target: string, data: string | Uint8Array): Promise<void> {
    try {
      await writeWhole(target, data, this.#fileMode);
    } catch (error) {
      if (place.scoped && absent(error)) throw new DocumentScopeError("scope_missing", undefined, { cause: error });
      throw error;
    }
  }

  async put(document: StoredDocument, context?: DocumentContext): Promise<void> {
    if (!fileId(document.meta.id)) throw new Error("Invalid document ID.");
    const place = await this.#make(context);
    const files = filesOf(place.folder, document.meta.id);
    await this.#clearExpired(place, document.meta.id);
    // In the turn of the document's changes (since 0.10.2): a patchMeta of this store never writes
    // the metadata of the document it read over this one.
    await this.#inTurn(files.meta, async () => {
      await this.#write(place, files.text, document.text);
      // Write metadata last: a document without metadata is treated as absent.
      await this.#write(place, files.meta, JSON.stringify(document.meta));
    });
  }

  /**
   * The metadata of a document in `place`, or undefined. An expired one is missing, and its files
   * stay (since 0.99.18: a read removed them): `sweep` removes them, and tells of the document.
   */
  async #meta(place: Place, id: string): Promise<DocumentMeta | undefined> {
    let raw: string;
    try {
      raw = await readFile(filesOf(place.folder, id).meta, { encoding: "utf8", flag: READ_FLAGS });
    } catch (error) {
      // Only a file that is not there (or a link, not followed) means that the document is not
      // there. A read that failed for another reason is thrown, so that a busy volume is not taken
      // for a deleted document.
      if (this.#unreadable(place, error)) return undefined;
      throw error;
    }
    // Metadata that cannot be parsed is an upload being written by a server of 0.3.x, or damaged: absent.
    const meta = parseMeta(raw);
    if (!meta) return undefined;
    return expired(meta, this.now()) ? undefined : meta;
  }

  /**
   * Removes an expired document that is still kept under `id`, before a file of a new one is
   * written there (0.99.18). A read no longer removes it, so without this its original or its
   * index would become the new document's when that one brings none. In the turn of the document's
   * changes. No sweep tells of it: the ID names the new document now. A document that is not
   * expired, or whose metadata cannot be read, is left as it is.
   */
  async #clearExpired(place: Place, id: string): Promise<void> {
    const files = filesOf(place.folder, id);
    await this.#inTurn(files.meta, async () => {
      const raw = await readFile(files.meta, { encoding: "utf8", flag: READ_FLAGS }).catch(() => undefined);
      const meta = raw === undefined ? undefined : parseMeta(raw);
      if (meta && expired(meta, this.now())) await this.#remove(place, id);
    });
  }

  async getMeta(id: string, context?: DocumentContext): Promise<DocumentMeta | undefined> {
    if (!fileId(id)) return undefined;
    const place = await this.#find(context);
    return place && this.#meta(place, id);
  }

  async get(id: string, context?: DocumentContext): Promise<StoredDocument | undefined> {
    if (!fileId(id)) return undefined;
    const place = await this.#find(context);
    const meta = place && await this.#meta(place, id);
    if (!place || !meta) return undefined;
    try {
      return { meta, text: await readFile(filesOf(place.folder, id).text, { encoding: "utf8", flag: READ_FLAGS }) };
    } catch (error) {
      if (this.#unreadable(place, error)) return undefined;
      throw error;
    }
  }

  async readTextRange(id: string, start: number, end: number, context?: DocumentContext): Promise<Uint8Array | undefined> {
    if (!fileId(id)) return undefined;
    const place = await this.#find(context);
    if (!place) return undefined;
    let handle;
    try {
      handle = await open(filesOf(place.folder, id).text, READ_FLAGS);
    } catch (error) {
      if (this.#unreadable(place, error)) return undefined;
      throw error;
    }
    try {
      // Not zero-filled first: every byte that is returned is read from the file.
      const buffer = Buffer.allocUnsafe(Math.max(0, end - start));
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return filled === buffer.length ? buffer : buffer.subarray(0, filled);
    } finally {
      await handle.close();
    }
  }

  async putIndex(id: string, index: Uint8Array, context?: DocumentContext): Promise<void> {
    if (!fileId(id)) throw new Error("Invalid document ID.");
    const place = await this.#make(context);
    await this.#clearExpired(place, id);
    await this.#write(place, filesOf(place.folder, id).index, index);
  }

  async getIndex(id: string, context?: DocumentContext): Promise<Uint8Array | undefined> {
    if (!fileId(id)) return undefined;
    const place = await this.#find(context);
    if (!place) return undefined;
    try {
      const file = await readFile(filesOf(place.folder, id).index, { flag: READ_FLAGS });
      return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    } catch (error) {
      this.#unreadable(place, error);
      return undefined;
    }
  }

  /**
   * Removes the metadata, then the other files. True only when this call removed the metadata.
   * When the metadata cannot be removed, the error is thrown and nothing else is touched: the
   * document stays whole. Once it is gone, the document is gone: a text, index or original that
   * cannot be removed now is left for `sweep`.
   *
   * Since 0.10.0 the metadata is first renamed to a name of this call's own (`<id>.json.<8 hex>.tmp`),
   * then that name is removed, and the removal is this call's only when that succeeds. On Windows
   * two unlinks of one file at the same moment can both succeed (the file goes when the last handle
   * closes), so two sweeps counted one document twice, and two deletes both said true. A rename of
   * a name that is gone fails (ENOENT); two renames of one file can both succeed on Windows, when
   * both opened it before either moved it, but the file then has the last name only, and only that
   * call's unlink finds it. The rename is tried again while Windows refuses it for a moment
   * (EPERM, EBUSY, EACCES: a reader or a scanner has the file open), as a write's is. A name of
   * this call's own that cannot be removed now (it is renamed already: the document is gone) is
   * left for `sweep`, which removes temporary files once they are old, and the removal counts. The
   * rename keeps the time the metadata was written, so the sweep reads the age of such a name from
   * its last change (ctime), which the rename sets: a sweep on another server between the rename
   * and the unlink leaves it. Since 0.99.9 such a removal counts only while the name is still there
   * (or cannot be looked at either): when it is gone, another call's rename took the file away
   * under this one, as on Windows, and the removal is that call's.
   */
  async #remove(place: Place, id: string): Promise<boolean> {
    const files = filesOf(place.folder, id);
    const claim = temporaryOf(files.meta);
    let existed: boolean;
    try {
      await retried(() => rename(files.meta, claim));
      existed = true;
    } catch (error) {
      if (!missing(error)) throw error;
      existed = false;
    }
    // A claim whose name cannot be removed now is this call's only while the name is there: on
    // Windows another call's rename can take the file away under it, and the unlink of the name
    // left behind then fails with something other than ENOENT (0.99.9).
    if (existed) existed = await removeFile(claim).catch(() => lstat(claim).then(() => true, (error: unknown) => !missing(error)));
    await Promise.allSettled([files.text, files.original, files.index].map(removeFile));
    return existed;
  }

  async delete(id: string, context?: DocumentContext): Promise<boolean> {
    if (!fileId(id)) return false;
    const place = await this.#find(context, true);
    // In the turn of the document's changes, as put (0.10.2).
    return place ? this.#inTurn(filesOf(place.folder, id).meta, () => this.#remove(place, id)) : false;
  }

  /**
   * The metadata of the documents in the folder of the scope of `context` (in the directory, without
   * `scopes`), without the expired ones. It reads every metadata file of the folder,
   * `sweepConcurrency` at a time: a folder of one chat holds few, but the directory of a store
   * without scopes may hold many. Only metadata that names its own file counts (the application's
   * `notes.json` in a folder it shares is not a document), and nothing is removed: that is
   * `sweep`'s. A folder that is not there gives none. New in 0.10.2.
   */
  async list(context?: DocumentContext): Promise<DocumentMeta[]> {
    const place = await this.#find(context);
    if (!place) return [];
    let entries: Dirent[];
    try {
      entries = await readdir(place.folder, { withFileTypes: true });
    } catch (error) {
      if (this.#unreadable(place, error)) return [];
      throw error;
    }
    const ids = entries.flatMap((entry) => {
      const match = entry.isFile() ? FILE_NAME.exec(entry.name) : null;
      return match && match[2] === "json" && match[3] === undefined && fileId(match[1]!) ? [match[1]!] : [];
    });
    const now = this.now();
    const slots = new Limiter(this.#sweepConcurrency);
    const metas = await Promise.all(ids.map(async (id) => {
      const release = await slots.acquire();
      try {
        const raw = await readFile(filesOf(place.folder, id).meta, { encoding: "utf8", flag: READ_FLAGS });
        const meta = parseMeta(raw);
        return meta && meta.id === id && !expired(meta, now) ? meta : undefined;
      } catch (error) {
        // Gone since the listing, or a link: not listed. In a folder the application shares, a
        // file of a name the library does not make that it may not read is the application's, and
        // is skipped, as sweep leaves it. Any other failure is the volume's.
        if (this.#unreadable(place, error) || (place.shared && !DOCUMENT_ID_PATTERN.test(id) && (code(error) === "EACCES" || code(error) === "EPERM"))) return undefined;
        throw error;
      } finally {
        release();
      }
    }));
    return metas.filter((meta): meta is DocumentMeta => meta !== undefined);
  }

  /**
   * Changes the fields of `patch` in the metadata of the document `id` whose `createdAt` is
   * `patch.createdAt` (`DocumentStore.patchMeta`): the metadata is read, changed and written whole
   * under a temporary name and then renamed, as `put` writes it, and no other file is touched.
   * Changes of one document by this store take turns with each other and with its `put` and
   * `delete`, so two at once both stay, and a document deleted and stored again meanwhile is never
   * written over. Across servers sharing the folder nothing makes them take turns: a change on one
   * server at the moment of a delete and a new `put` on another can still write the old metadata
   * over the new document, or leave metadata without text (reads take it as missing, `getMeta` and
   * `list` still show it until `sweep` removes it). The later write wins. Undefined when the document is not there, has expired, or is another one
   * stored under the ID since, and nothing is written. A delete that ends between the read and the
   * write would leave metadata without text: the text is looked for after the write, and without it
   * the metadata is removed again and the answer is undefined (a delete on another server at the
   * same moment can still leave it, which reads take as missing and `sweep` removes). New in 0.10.2.
   */
  async patchMeta(id: string, patch: MetaPatch, context?: DocumentContext): Promise<DocumentMeta | undefined> {
    if (!fileId(id)) return undefined;
    // A write, and maybe a removal: the folder of the scope is checked again, as for delete.
    const place = await this.#find(context, true);
    if (!place) return undefined;
    const files = filesOf(place.folder, id);
    return this.#inTurn(files.meta, async () => {
      const meta = await this.#meta(place, id);
      if (!meta || !patchedOne(meta, patch)) return undefined;
      const next = patched(meta, patch);
      const written = JSON.stringify(next);
      await this.#write(place, files.meta, written);
      const text = await lstat(files.text).catch((error: unknown) => (absent(error) ? undefined : null));
      if (text === undefined) {
        // A delete on another server ended meanwhile: the metadata just written is removed again,
        // only while it is still what this call wrote (a document stored since is left alone).
        const now = await readFile(files.meta, { encoding: "utf8", flag: READ_FLAGS }).catch(() => undefined);
        if (now === written) await this.#remove(place, id).catch(() => undefined);
        return undefined;
      }
      return next;
    });
  }

  /** The changes of one file of this store, one at a time (`patchMeta`). */
  readonly #turns = new Map<string, Promise<unknown>>();

  async #inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.#turns.get(key) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(work);
    const settled = mine.catch(() => undefined);
    this.#turns.set(key, settled);
    try {
      return await mine;
    } finally {
      if (this.#turns.get(key) === settled) this.#turns.delete(key);
    }
  }

  async putOriginal(id: string, bytes: Uint8Array, context?: DocumentContext): Promise<void> {
    if (!fileId(id)) throw new Error("Invalid document ID.");
    const place = await this.#make(context);
    await this.#clearExpired(place, id);
    // Written before the metadata (see put): until that exists, the document is treated as absent.
    await this.#write(place, filesOf(place.folder, id).original, bytes);
  }

  async getOriginal(id: string, context?: DocumentContext): Promise<Uint8Array | undefined> {
    if (!fileId(id)) return undefined;
    const place = await this.#find(context);
    // The metadata decides whether the document is still there: an expired one has no original to give.
    if (!place || !await this.#meta(place, id)) return undefined;
    try {
      const file = await readFile(filesOf(place.folder, id).original, { flag: READ_FLAGS });
      return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    } catch (error) {
      if (this.#unreadable(place, error)) return undefined;
      throw error;
    }
  }

  /**
   * Removes expired documents and returns the metadata of each one, as it was stored (since
   * 0.99.18: it returned their number): those whose metadata this sweep removed, so that two
   * sweeps at once tell of each document once. Also removes files that belong to no document, and
   * temporary files, once they are older than `orphanAgeMs`. A document whose metadata is not
   * valid is removed only when that file is that old too: it may be being written by a server of
   * an older version, which does not write whole files. What is removed without metadata that can
   * be read (those files, and metadata whose text is gone) is not in the list: there is no
   * document to tell of.
   *
   * A document whose metadata could not be read at all (the volume did not answer, too many files
   * were open) is left alone, whatever its age: the next sweep looks at it again. A document that
   * cannot be removed is left for the next sweep too, and does not stop this one.
   *
   * With `scopes`: with a scope in `context`, the folder of that scope only. Without one, every
   * scope's: it goes down exactly `scopes.depth` levels of folders, into folders whose names pass
   * `isSafeScopeSegment` only, and follows no link. With `unscoped: "root"`, the directory itself too.
   * Without `scopes`, the context is not used.
   */
  async sweep(now = this.now(), context?: DocumentContext): Promise<DocumentMeta[]> {
    const slots = new Limiter(this.#sweepConcurrency);
    const pool: Pool = async (task) => {
      const release = await slots.acquire();
      try {
        return await task();
      } finally {
        release();
      }
    };
    const scopes = this.#scopes;
    if (!scopes) return this.#sweepFolder({ folder: this.directory, shared: true, scoped: false }, now, pool);
    const scope = this.#scopeOf(context);
    if (scope !== undefined) {
      const place = await this.#find({ scope }, true);
      return place ? this.#sweepFolder(place, now, pool) : [];
    }
    const removed = scopes.unscoped === "root" ? await this.#sweepFolder({ folder: this.directory, shared: true, scoped: false }, now, pool) : [];
    // The folders of the scopes, a few at a time: one pool bounds the file system calls of all of them.
    const running = new Set<Promise<void>>();
    for await (const folder of this.#scopeFolders(pool)) {
      const sweeping: Promise<void> = this.#sweepFolder({ folder, shared: scopes.folder === "", scoped: true }, now, pool)
        .then((found) => { removed.push(...found); }, () => undefined)
        .finally(() => running.delete(sweeping));
      running.add(sweeping);
      if (running.size >= this.#sweepConcurrency) await Promise.race(running);
    }
    await Promise.all(running);
    return removed;
  }

  /** The folders of the store in every scope's folder, found one level at a time, depth first. */
  async *#scopeFolders(pool: Pool): AsyncGenerator<string> {
    const scopes = this.#scopes!;
    const walk = async function* (folder: string, level: number): AsyncGenerator<string> {
      let entries: Dirent[];
      try {
        entries = await pool(() => readdir(folder, { withFileTypes: true }));
      } catch {
        return;
      }
      for (const entry of entries) {
        // A link is not a directory here: it is never followed. Nor is a folder the application
        // keeps beside the scopes, whose name is not one a scope may have.
        if (!entry.isDirectory() || !isSafeScopeSegment(entry.name)) continue;
        const next = path.join(folder, entry.name);
        if (level + 1 < scopes.depth) {
          yield* walk(next, level + 1);
          continue;
        }
        if (!scopes.folder) {
          yield next;
          continue;
        }
        const documents = path.join(next, scopes.folder);
        const info = await pool(() => lstat(documents)).catch(() => undefined);
        if (info?.isDirectory()) yield documents;
      }
    };
    yield* walk(this.directory, 0);
  }

  /** Sweeps one folder: the metadata of the expired documents it removed. Never throws: a folder that cannot be listed gives none. */
  async #sweepFolder(place: Place, now: Date, pool: Pool): Promise<DocumentMeta[]> {
    let entries: Dirent[];
    try {
      entries = await pool(() => readdir(place.folder, { withFileTypes: true }));
    } catch {
      return [];
    }
    const files = new Map<string, string[]>();
    for (const entry of entries) {
      const match = entry.isFile() ? FILE_NAME.exec(entry.name) : null;
      if (!match) continue;
      const list = files.get(match[1]!) ?? [];
      list.push(entry.name);
      files.set(match[1]!, list);
    }
    const found = await Promise.all([...files].map(([id, names]) => this.#sweepDocument(place, id, names, now, pool)));
    return found.filter((meta): meta is DocumentMeta => meta !== undefined);
  }

  /**
   * Sweeps the files of one ID in a folder: the metadata of the expired document it removed, or
   * undefined when it removed none, or one that is no document to tell of (metadata that is not
   * valid, or whose text is gone).
   */
  async #sweepDocument(place: Place, id: string, names: string[], now: Date, pool: Pool): Promise<DocumentMeta | undefined> {
    const metaFile = `${id}.json`;
    const old = async (entry: string) => {
      const info = await pool(() => stat(path.join(place.folder, entry))).catch(() => undefined);
      if (info === undefined) return false;
      // A temporary name of the metadata may be the claim of a delete under way (`#remove`): the
      // metadata renamed, with the time it was written. Its age is from the rename, which sets the
      // time of its last change (ctime, on Linux, NFS and NTFS): a claim of a live document is
      // never taken for an old file, which would leave the delete without it (0.10.0).
      const since = entry.startsWith(`${metaFile}.`) && entry.endsWith(".tmp") ? Math.max(info.mtimeMs, info.ctimeMs) : info.mtimeMs;
      return now.getTime() - since >= this.orphanAgeMs;
    };
    // In a folder of the store's own, every file named like a document's is the store's. In one the
    // application shares, a file of an application's ID is, only when its metadata names it.
    const ours = !place.shared || DOCUMENT_ID_PATTERN.test(id);
    const hasMeta = names.includes(metaFile);
    if (hasMeta) {
      let raw: string | undefined;
      try {
        raw = await pool(() => readFile(path.join(place.folder, metaFile), { encoding: "utf8", flag: READ_FLAGS }));
      } catch (error) {
        // Not read is not the same as not valid: nothing of this document is touched.
        if (!missing(error)) return undefined;
      }
      if (raw !== undefined) {
        const meta = parseMeta(raw);
        const known = meta !== undefined && (ours || meta.id === id);
        // Since 0.10.2, metadata whose text is gone is removed too, once it is old: a document
        // changed on one server while another deleted it can be left so, and reads take it as missing.
        const textless = known && ours && !names.includes(`${id}.txt`) && await old(metaFile);
        if (known ? expired(meta!, now) || textless : ours && await old(metaFile)) {
          // Told only when this sweep removed the metadata (another sweep at the same time may
          // have), and only of a document that expired.
          const told = known && expired(meta!, now) ? meta : undefined;
          return await pool(() => this.#remove(place, id)).then((existed) => (existed ? told : undefined), () => undefined);
        }
      }
    }
    // Temporary files of this ID, and, when they are the store's, the files of a document without
    // metadata, once they are old.
    for (const entry of names) {
      if (entry === metaFile || (!entry.endsWith(".tmp") && (hasMeta || !ours))) continue;
      if (await old(entry)) await pool(() => rm(path.join(place.folder, entry), { force: true })).catch(() => undefined);
    }
    return undefined;
  }
}

/** The methods of a store that tell how it reads and writes a document: a subclass that changes one changes them all. */
const CORE_METHODS = ["put", "get", "getMeta", "delete"] as const;

/**
 * The store's `list` or `patchMeta`, when the library may use it (0.10.2). A subclass of
 * `MemoryDocumentStore` or `FileDocumentStore` written for 0.10.1 that changes how documents are
 * read or written (its own `put`, `get`, `getMeta` or `delete`: a key prefix, encryption) inherits
 * the built-in `list` and `patchMeta`, which would go past those changes: they are not used for it,
 * as if it had none, until it has its own. Any other store's method is used as it is.
 */
export function usableStoreMethod<K extends "list" | "patchMeta">(store: DocumentStore, name: K): DocumentStore[K] | undefined {
  const method = store[name];
  if (typeof method !== "function") return undefined;
  for (const Base of [MemoryDocumentStore, FileDocumentStore] as const) {
    if (!(store instanceof Base)) continue;
    const own = Base.prototype as unknown as DocumentStore;
    // The subclass's own: used.
    if (method !== own[name]) return method;
    return CORE_METHODS.some((core) => store[core] !== own[core]) ? undefined : method;
  }
  return method;
}
