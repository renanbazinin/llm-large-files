// aggregate_table's sheet errors list the workbook's sheet names (TOOLS-4, 0.99.15, decision 22),
// as its column errors list the table's columns (test/event-columns.test.ts). The model keeps the
// full error. Events, steps, run.error and SSE say "No such sheet" or "Ambiguous sheet" with a
// count, and neither the names nor the name the model gave: with eventResults off they carry no
// text of the documents (principle 9). test/structure-0.99.15.test.ts checks the words one by one;
// this runs them through askStream, writeSseEvents and a failed question.
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { askStream, createLargeFiles, MemoryDocumentStore, type AskEvent, type AskOptions, type ModelRequest, type ToolResultVerdict } from "llm-large-files";
import { writeSseEvents } from "llm-large-files/node";
import { calls, fakeModel, says } from "./fake-model.js";
import { fakeResponse } from "./privacy-fixtures.js";
import { REL, RELS, S } from "./xlsx-fixtures.js";

/** The planted sheet names. The model below types "Payroll" and "Minutes", never these marks. */
const SHEETS = ["QZSECRETA Minutes", "QZBOARDB Minutes", "QZTHIRDC"];
const MARKS = ["QZSECRETA", "QZBOARDB", "QZTHIRDC"];

/** A workbook of these sheets, each a small table with a header row. */
async function workbook(names: string[]): Promise<Uint8Array> {
  const archive = new JSZip();
  archive.file("xl/workbook.xml", `<workbook ${S}><sheets>${names.map((name, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`);
  archive.file("xl/_rels/workbook.xml.rels", `<Relationships ${RELS}>${names.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`);
  names.forEach((_, index) => archive.file(`xl/worksheets/sheet${index + 1}.xml`, `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>x</t></is></c><c r="B2"><v>${index + 1}</v></c></row></sheetData></worksheet>`));
  return archive.generateAsync({ type: "uint8array" });
}

async function library() {
  const files = createLargeFiles({ requireOwner: false, store: new MemoryDocumentStore(), budget: { inlineTokens: 10 } });
  const meta = await files.ingest({ id: "w-1", name: "book.xlsx", bytes: await workbook(SHEETS) });
  return { files, meta };
}

/** The two sheet errors, by the sheet the model names. */
const CASES = [
  { what: "a sheet the workbook does not have", table: "Payroll", told: "No such sheet in this workbook, which has 3 sheets." },
  { what: "a part of the names of two sheets", table: "Minutes", told: "Ambiguous sheet: the name given matches more than one of the 3 sheets of this workbook." },
];

type Run = { events: AskEvent[]; sse: string; requests: ModelRequest[]; steps: string[] };

async function ask(table: string, options: Partial<AskOptions> & { fail?: boolean; twice?: boolean } = {}): Promise<Run> {
  const { files, meta } = await library();
  const call = { name: "aggregate_table", args: { document_id: meta.id, table, metrics: ["sum:Amount"] } };
  const model = fakeModel([
    calls(options.twice ? [{ id: "c1", ...call }, { id: "c2", ...call }] : [{ id: "c1", ...call }]),
    options.fail ? Object.assign(new Error("HTTP 400"), { status: 400 }) : says("The total is 1."),
  ]);
  const events: AskEvent[] = [];
  const stream = askStream({ files, model, documentIds: [meta.id], messages: [{ role: "user", text: "Total?" }], retry: { retries: 0 }, ...options, onEvent: (event) => events.push(event) });
  const response = fakeResponse();
  await writeSseEvents(response, stream, { heartbeatMs: 0 });
  const result = await stream.result.catch(() => undefined);
  const partial = events.find((event): event is Extract<AskEvent, { type: "run.error" }> => event.type === "run.error")?.partial;
  return { events, sse: response.body(), requests: model.requests, steps: result?.steps ?? partial?.steps ?? [] };
}

const sentErrors = (run: Run) => run.requests.flatMap((request) => request.messages.flatMap((message) => (message.role === "tools" ? message.answers.map((answer) => answer.result.error) : [])));
const toolEnds = (run: Run) => run.events.filter((event): event is Extract<AskEvent, { type: "tool.end" }> => event.type === "tool.end");

/** Fails when a planted sheet name reaches events (but tool.start, which holds the model's own arguments), SSE or steps. */
function expectNoNames(run: Run, label = "") {
  for (const mark of MARKS) {
    expect(JSON.stringify(run.events.filter((event) => event.type !== "tool.start")), `${label} events: ${mark}`).not.toContain(mark);
    expect(run.sse.split("\n\n").filter((block) => !block.includes("event: tool.start")).join("\n\n"), `${label} SSE: ${mark}`).not.toContain(mark);
    expect(JSON.stringify(run.steps), `${label} steps: ${mark}`).not.toContain(mark);
  }
}

describe("aggregate_table's sheet errors in events (TOOLS-4)", () => {
  for (const { what, table, told } of CASES) {
    it(`${what}: the model gets the sheet names, events, steps and SSE a count`, async () => {
      const { files, meta } = await library();
      const raw = await files.tools([meta]).execute("aggregate_table", { document_id: meta.id, table, metrics: ["sum:Amount"] });
      expect(String(raw.error)).toContain("QZBOARDB Minutes");
      const run = await ask(table);
      expect(sentErrors(run)).toEqual([raw.error]);
      expectNoNames(run);
      const [end] = toolEnds(run);
      expect(end).toMatchObject({ outcome: "error", error: told });
      expect(end!.step).toMatch(new RegExp(` — failed: ${told.replace(/[.()]/g, "\\$&")}$`));
      expect(run.steps.at(-1)).toBe(end!.step);
      // The name the model typed is not in the error's words either.
      expect(told).not.toContain(table);
    });
  }

  it("a hook that keeps the result, or sends a copy or a changed copy of it, does not bring the names back", async () => {
    const hooks: Array<(result: Record<string, unknown>) => ToolResultVerdict | undefined> = [
      () => undefined,
      (result) => ({ result: { ...result } }),
      (result) => ({ result: JSON.parse(JSON.stringify(result)) as Record<string, unknown> }),
    ];
    for (const { table, told } of CASES) {
      for (const hook of hooks) {
        for (const twice of [false, true]) {
          const run = await ask(table, { onToolResult: ({ result }) => hook(result), twice });
          expectNoNames(run, `${table} ${String(hook)} ${twice}`);
          for (const end of toolEnds(run)) if (end.error !== undefined) expect(end.error).toBe(told);
          expect(sentErrors(run)[0]).toContain("QZBOARDB Minutes");
        }
      }
    }
  });

  it("with eventResults, tool.end's result is the result as sent; its error stays short", async () => {
    const run = await ask(CASES[1]!.table, { eventResults: true });
    const [end] = toolEnds(run);
    expect(end!.error).toBe(CASES[1]!.told);
    expect(String(end!.result?.error)).toContain("QZBOARDB Minutes");
  });

  it("a question that fails after the call: run.error's partial steps, onEvent and SSE, carry the count only", async () => {
    for (const { table, told } of CASES) {
      const run = await ask(table, { fail: true });
      const failed = run.events.at(-1) as Extract<AskEvent, { type: "run.error" }>;
      expect(failed.type).toBe("run.error");
      expect(failed.partial?.steps.at(-1)).toContain(told);
      for (const mark of MARKS) {
        expect(JSON.stringify(failed), mark).not.toContain(mark);
        expect(run.sse.slice(run.sse.indexOf("event: run.error")), mark).not.toContain(mark);
      }
      expectNoNames(run, table);
    }
  });
});
