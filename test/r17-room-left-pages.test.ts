// 0.99.17 review G6: room_left (u10) counts the page images a view_pages result carries, as the
// next request's size does.
import "./load-pdf-libraries.js";
import { describe, expect, it, vi } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore } from "llm-large-files";
import type { RenderBackend } from "../src/pdf-images.js";
import { pdfWithPictures } from "./pdf-fixtures.js";
import { calls, fakeModel, says } from "./fake-model.js";

vi.mock("../src/pdf-images.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/pdf-images.js")>();
  const backend: RenderBackend = {
    async open(bytes) {
      const pageCount = Buffer.from(bytes).toString("latin1").match(/\/Type \/Page /g)?.length ?? 0;
      return { pageCount, pageSize: async () => ({ width: 612, height: 792 }), async draw(page) { return new Uint8Array(2_000).fill(page % 251); }, close: async () => undefined };
    },
  };
  return { ...actual, loadRenderBackend: async () => backend };
});

describe("room_left after view_pages (G6)", () => {
  it("drops by the pages' tokens once a view_pages result with images is in", { timeout: 60_000 }, async () => {
    const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), keepOriginals: ["pdf"] });
    const meta = await files.ingest({ name: "album.pdf", bytes: pdfWithPictures(6) });
    const pageTokens = 3_500;
    const model = fakeModel([
      calls([
        { id: "c1", name: "view_pages", args: { document_id: meta.id, from_page: 1, to_page: 3 } },
        { id: "c2", name: "read_document", args: { document_id: meta.id, start_line: 1, end_line: 5 } },
      ], { usage: { inputTokens: 55_000, outputTokens: 10 } }),
      says("Done."),
    ], { contextTokens: 100_000, outputTokens: 0, toolFileTypes: ["image/jpeg"], pageTokens });
    const estimates: number[] = [];
    const result = await askWithFiles({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "What do pages 1-3 show?" }], onEvent: (e: any) => { if (e.type === "request.start") estimates.push(e.estimatedInputTokens ?? 0); } });
    const limit = result.budget.contextTokens - Math.floor(result.budget.reservedTokens / 2);
    const round = model.requests[1]!.messages.at(-1) as any;
    const view = round.answers[0];
    const read = round.answers[1];
    const pages = view.files.length;
    expect(pages).toBeGreaterThan(0);
    const nextRoom = limit - (55_000 + (estimates[1]! - estimates[0]!));
    expect(Number(read.result.room_left)).toBeLessThanOrEqual(Math.max(0, nextRoom));
    expect(Number(read.result.room_left)).toBeLessThanOrEqual(limit - 55_000 - pages * pageTokens);
    expect(Number(view.result.room_left)).toBeLessThanOrEqual(limit - 55_000 - pages * pageTokens);
  });
});
