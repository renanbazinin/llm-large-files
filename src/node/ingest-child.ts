// The child process of `createIsolatedExtractors` (isolated.ts): it reads the files it is sent with
// the built-in extractors, one at a time, and answers over the IPC channel. It runs with a heap
// limit of its own: a file that would exhaust the memory kills this process, not the server. With
// `permissions` (0.99.18) it also runs under Node's permission model: it reads only what it must
// load, writes nothing and starts nothing, and is sent the bytes of every file, never a path.
import { createPdfExtractor, extractText, type PdfExtractorOptions } from "../extract.js";
import { EXTRACTED_META_FIELDS } from "../meta-fields.js";
import { formatBytes } from "../plan.js";
import { readSource } from "../source.js";
import type { DocumentFormat, ExtractedText, ExtractProgress } from "../types.js";

/**
 * A file to read: its bytes, or, for a file ingested from a path (0.9.0), its path, which the child
 * reads itself, at most `maxUploadBytes + 1` bytes: the bytes are then empty, and the server reads
 * nothing of the file.
 */
export type ChildJob = {
  type: "extract";
  id: number;
  bytes: Uint8Array;
  path?: string;
  input: { name: string; mimeType: string; format: DocumentFormat; scannedPages?: number; maxTextBytes?: number; maxPages?: number; maxUploadBytes?: number; progress: boolean };
  pdf?: PdfExtractorOptions;
};

/** What the child answers. */
export type ChildMessage =
  | { type: "ready" }
  | { type: "progress"; id: number; progress: ExtractProgress }
  | { type: "done"; id: number; result: ExtractedText }
  | {
      type: "error";
      id: number;
      message: string;
      name: string;
      code?: string;
      syscall?: string;
      /** For a refusal of Node's permission model (`code` "ERR_ACCESS_DENIED"): what was refused ("FileSystemRead") and of what. New in 0.99.18. */
      permission?: string;
      resource?: string;
    };

const send = (message: ChildMessage) => {
  process.send?.(message);
};

process.on("message", (message: ChildJob | { type: "abort"; id: number }) => {
  if (message?.type === "extract") void run(message);
});

// The parent went away: nothing is left to answer.
process.on("disconnect", () => process.exit(0));

let pdfExtractor: { options: string; extract: ReturnType<typeof createPdfExtractor> } | undefined;

async function run(job: ChildJob): Promise<void> {
  try {
    const options = JSON.stringify(job.pdf ?? {});
    if (job.input.format === "pdf" && pdfExtractor?.options !== options) pdfExtractor = { options, extract: createPdfExtractor(job.pdf ?? {}) };
    const { progress, maxUploadBytes, ...input } = job.input;
    // A file at a path is read here, once, never past the upload limit, and hashed as it is read.
    let bytes = job.bytes;
    let file: ExtractedText["file"];
    if (job.path !== undefined) {
      const most = maxUploadBytes ?? Number.POSITIVE_INFINITY;
      const read = await readSource(job.path, most, { keep: true });
      if (read.size === 0) throw new Error(`${input.name} is empty.`);
      if (read.size > most) throw new Error(`${input.name} is larger than the ${formatBytes(most)} upload limit.`);
      bytes = read.bytes!;
      file = { bytes: read.size, sha256: read.sha256 };
    }
    const result = await extractText(bytes, {
      ...input,
      ...(progress ? { onProgress: (report: ExtractProgress) => send({ type: "progress", id: job.id, progress: report }) } : {}),
    }, job.input.format === "pdf" && pdfExtractor ? { pdf: pdfExtractor.extract } : {});
    const { text, pages, encoding, replacedCharacters, headings, notesLines } = result;
    // What the extractors of 0.99.15 and 0.99.16 find besides the text (`EXTRACTED_META_FIELDS`), passed on as
    // they are: ingest checks them, as it checks those of an extractor of the application's own.
    const found = Object.fromEntries(EXTRACTED_META_FIELDS.flatMap((field) => (result[field] !== undefined ? [[field, result[field]]] : [])));
    // The lines of a deck's speaker-notes markers too (0.99.14), for the locators of its sources.
    send({ type: "done", id: job.id, result: { text, ...(pages !== undefined ? { pages } : {}), ...(encoding !== undefined ? { encoding } : {}), ...(replacedCharacters !== undefined ? { replacedCharacters } : {}), ...(file ? { file } : {}), ...(headings !== undefined ? { headings } : {}), ...(notesLines !== undefined ? { notesLines } : {}), ...found } });
  } catch (error) {
    // A system error keeps its code and system call: the server tells it apart from a file that cannot be read.
    // So does a refusal of the permission model: it is the server's set-up, or a file that reached for one it may not read.
    const { code, syscall, permission, resource } = (error ?? {}) as { code?: unknown; syscall?: unknown; permission?: unknown; resource?: unknown };
    send({
      type: "error",
      id: job.id,
      message: error instanceof Error ? error.message : String(error),
      name: error instanceof Error ? error.name : "Error",
      ...(typeof code === "string" ? { code } : {}),
      ...(typeof syscall === "string" ? { syscall } : {}),
      ...(code === "ERR_ACCESS_DENIED" && typeof permission === "string" ? { permission } : {}),
      ...(code === "ERR_ACCESS_DENIED" && typeof resource === "string" ? { resource } : {}),
    });
  }
}

send({ type: "ready" });
