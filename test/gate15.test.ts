// The 0.99.17 gate chat (E8, decision 97), offline: a scripted 15-question chat over one 8,000-line
// log, through the real gemini() adapter and a scripted fetch, as probes/history-cost/gate15.mjs of
// the 0.99.17 research. Three scripts: "mixed" (a whole read in Q1, Q4, Q7, Q10, Q13; the other
// questions read 200 lines twice, 600 lines apart, and search), "reads" (every question so) and
// "reads3" (three 300-line reads a question). P0 sends every stored round full; C2 stores full rounds
// and asks with `history: { fullQuestions: 2, wholeReads: 2 }`. Measured: the library's estimate of
// each question's first chat request. P0 runs in the same test as the baseline of "half of
// 0.99.12's" (re-read as decision 86 re-based phase 2: half of full rounds on this build). Note:
// on reads and reads3 the 0.99.13 guide's own recipe already passed the reads line; the policy's
// gain there is the option 1.0 can turn on. Prefix reuse is printed, never gated (principle 5).
import { describe, expect, it } from "vitest";
import { askWithFiles, createLargeFiles, MemoryDocumentStore, type AskOptions, type ChatMessage, type ToolTurn } from "llm-large-files";
import { gemini, geminiApi } from "llm-large-files/gemini";
import { fakeFetch, serviceLog, utf8 } from "llm-large-files/testing";

type Script = "mixed" | "reads" | "reads3";
type Policy = "P0" | "C2";
const QUESTIONS = 15;
const WR = "analyze_whole_document";
const CLOCK = () => new Date("2026-11-20T08:00:00.000Z");

const proseOf = (q: number) => `Answer ${q}: ${"The errors cluster around worker-3 and the orders API; latency spikes follow each ERROR line by about two seconds (app.log L97). ".repeat(12)}`.slice(0, 1_500);
const analysisOf = (q: number) => `Timeline ${q}:\n${Array.from({ length: 240 }, (_, i) => `- ${String(i).padStart(3, "0")} ERROR at line ${97 * (i + 1)} on worker-${i % 8}, request to /api/v2/orders took long (L${97 * (i + 1)})`).join("\n")}`.slice(0, 24_000);
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const usage = { promptTokenCount: 1, candidatesTokenCount: 1 };
const textReply = (text: string) => json({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: usage });
const callReply = (calls: Array<{ name: string; args: Record<string, unknown> }>) => json({ candidates: [{ content: { role: "model", parts: calls.map((call) => ({ functionCall: call })) }, finishReason: "STOP" }], usageMetadata: usage });

type Body = { systemInstruction?: unknown; tools?: unknown; contents: Array<{ role: string; parts: Array<{ text?: string; functionResponse?: { response: Record<string, unknown> } }> }> };
const logical = (body: Body) => JSON.stringify({ s: body.systemInstruction ?? null, t: body.tools ?? null, c: body.contents });
function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

async function gateChat(script: Script, policy: Policy, window?: number) {
  const files = createLargeFiles({ store: new MemoryDocumentStore({ now: CLOCK }), now: CLOCK, requireOwner: false });
  const log = await files.ingest({ id: "app-log", name: "app.log", bytes: utf8(serviceLog(8_000)) });
  const isAnalysis = (q: number) => script === "mixed" && q % 3 === 1;
  const callsOf = (q: number) => {
    if (isAnalysis(q)) return [{ name: WR, args: { document_id: log.id, task: `Timeline of all errors (${q})` } }];
    if (script === "reads3") {
      const start = 1 + ((q * 300) % 7_000);
      return [0, 1, 2].map((k) => ({ name: "read_document", args: { document_id: log.id, start_line: start + k * 300, end_line: start + k * 300 + 299 } }));
    }
    const start = 1 + ((q * 600) % 7_000);
    return [
      { name: "read_document", args: { document_id: log.id, start_line: start } },
      { name: "read_document", args: { document_id: log.id, start_line: start + 600 } },
      { name: "search_document", args: { document_id: log.id, query: "ERROR", mode: "exact" } },
    ];
  };
  const stored: ChatMessage[] = [];
  const rows: Array<{ q: number; first: number; total: number; wholeOk: boolean; prefix: number | undefined }> = [];
  let previousLast: Body | undefined;
  let wholeReadsSoFar = 0;
  for (let q = 1; q <= QUESTIONS; q++) {
    const question = `Question ${q}: ${isAnalysis(q) ? "give me the full timeline of errors" : "what happened around the errors in this window?"}`;
    let chatInQuestion = 0;
    const ff = fakeFetch([(sent) => {
      const body = sent.body as Body;
      if (!body.tools && !(body.contents ?? []).some((content) => content.role === "model")) {
        const prompt = body.contents?.[0]?.parts?.[0]?.text ?? "";
        return textReply(prompt.includes("<notes>") ? analysisOf(q) : `Notes on this part: ERROR lines found, see L${q * 97}. `.repeat(40));
      }
      chatInQuestion++;
      return chatInQuestion === 1 ? callReply(callsOf(q)) : textReply(proseOf(q));
    }]);
    const model = gemini(geminiApi({ apiKey: "test", model: "gemini-x" }), { fetch: ff.fetch, ...(window ? { contextTokens: window } : {}) });
    const estimates: number[] = [];
    const result = await askWithFiles({
      files, model, documentIds: [log.id], messages: [...stored, { role: "user", text: question }],
      ...(policy === "C2" ? { history: { fullQuestions: 2, wholeReads: 2 } } : {}),
      onEvent: (event) => { if (event.type === "request.start" && event.role !== "reader") estimates.push(event.estimatedInputTokens ?? 0); },
    } as AskOptions);
    const chatSent = ff.sent.map((sent) => sent.body as Body).filter((body) => body.tools || (body.contents ?? []).some((content) => content.role === "model"));
    // The whole-read answers of earlier questions, in every chat request of this question: those of
    // the 2 newest whole-read questions are there whole (each answer names its question, "Timeline q:").
    const expected = Math.min(2, wholeReadsSoFar);
    const newest = Array.from({ length: q - 1 }, (_, i) => i + 1).filter(isAnalysis).slice(-expected);
    const wholeOk = chatSent.every((body) => {
      const at = body.contents.findLastIndex((content) => content.role === "user" && content.parts.some((part) => typeof part.text === "string" && part.text.startsWith(`Question ${q}:`)));
      const answers = body.contents.slice(0, at).flatMap((content) => content.parts).flatMap((part) => (part.functionResponse ? [part.functionResponse.response] : [])).filter((response) => typeof response.answer === "string");
      const whole = answers.filter((response) => response.dropped !== true && String(response.answer).length > 6_100).map((response) => Number(/^Timeline (\d+):/.exec(String(response.answer))?.[1]));
      return whole.length >= expected && newest.every((n) => whole.includes(n));
    });
    const first = chatSent[0]!;
    rows.push({ q, first: estimates[0]!, total: estimates.reduce((sum, value) => sum + value, 0), wholeOk, prefix: previousLast ? Math.round((100 * commonPrefix(logical(previousLast), logical(first))) / logical(first).length) : undefined });
    previousLast = chatSent.at(-1);
    if (isAnalysis(q)) wholeReadsSoFar++;
    stored.push({ role: "user", text: question }, ...result.toolTurns as ToolTurn[], { role: "assistant", text: result.modelText });
  }
  const at = (q: number) => rows[q - 1]!.first;
  // The slope of the first requests of Q3, Q6, … Q15 (a whole read every third question).
  const points = rows.filter((row) => row.q % 3 === 0).map((row) => [row.q, row.first] as const);
  const mx = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const my = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  const slope = points.reduce((sum, [x, y]) => sum + (x - mx) * (y - my), 0) / points.reduce((sum, [x]) => sum + (x - mx) ** 2, 0);
  return {
    q3: at(3),
    q15: at(15),
    peak: Math.max(at(13), at(14), at(15)),
    slope,
    endpoints: (at(15) - at(3)) / 12,
    total: rows.reduce((sum, row) => sum + row.total, 0),
    wholeOk: rows.every((row) => row.wholeOk),
    prefix15: rows[14]!.prefix,
  };
}

const report = (script: string, window: string, p0: Awaited<ReturnType<typeof gateChat>>, c2: Awaited<ReturnType<typeof gateChat>>) => {
  console.log(`gate15 ${script} ${window}: P0 Q3 ${p0.q3} Q15 ${p0.q15} total ${p0.total} prefix ${p0.prefix15}% | C2 Q3 ${c2.q3} Q15 ${c2.q15} (${(c2.q15 / c2.q3).toFixed(2)}x) peak ${(c2.peak / c2.q3).toFixed(2)}x slope ${Math.round(c2.slope)} endpoints ${Math.round(c2.endpoints)} total ${c2.total} (${(c2.total / p0.total).toFixed(3)} of P0) prefix ${c2.prefix15}%`);
};

describe("gate15: a chat stays cheap (E8)", () => {
  it("mixed: Q15 at most 2.0 x Q3, the peak of Q13-Q15 at most 2.1 x, at most 3,000 a question, half of P0, whole reads whole", { timeout: 300_000 }, async () => {
    const p0 = await gateChat("mixed", "P0");
    const c2 = await gateChat("mixed", "C2");
    report("mixed", "1M", p0, c2);
    expect(c2.q15).toBeLessThanOrEqual(2.0 * c2.q3);
    expect(c2.peak).toBeLessThanOrEqual(2.1 * c2.q3);
    expect(c2.slope).toBeLessThanOrEqual(3_000);
    expect(c2.total).toBeLessThanOrEqual(0.5 * p0.total);
    expect(c2.wholeOk).toBe(true);
  });

  it("reads and reads3: at most 1.3 x Q3 and 1,500 a question, half of P0", { timeout: 300_000 }, async () => {
    for (const script of ["reads", "reads3"] as const) {
      const p0 = await gateChat(script, "P0");
      const c2 = await gateChat(script, "C2");
      report(script, "1M", p0, c2);
      expect(c2.q15).toBeLessThanOrEqual(1.3 * c2.q3);
      expect(c2.slope).toBeLessThanOrEqual(1_500);
      expect(c2.total).toBeLessThanOrEqual(0.5 * p0.total);
    }
  });

  it("mixed on 128K: the 2 newest whole reads stay whole in every chat request", { timeout: 300_000 }, async () => {
    const c2 = await gateChat("mixed", "C2", 128_000);
    console.log(`gate15 mixed 128K: C2 Q3 ${c2.q3} Q15 ${c2.q15} (${(c2.q15 / c2.q3).toFixed(2)}x) slope ${Math.round(c2.slope)} prefix ${c2.prefix15}%`);
    expect(c2.wholeOk).toBe(true);
  });
});
