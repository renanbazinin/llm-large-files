// The five-question chat of 0.99.17 (E30.2, decision 2's A/B; G56 of the 0.99.17 review): at the
// fifth question the treatment arm (history { fullQuestions: 2, wholeReads: 2 }) holds the first
// question's whole read only as a stand-in, so the model must read again, while the control (every
// round full) holds it whole. Q2 and Q3 make the chat's newer whole reads, which push Q1's out of
// the 2 the policy keeps; and Q1's answer need not hold what Q5 asks (the month's last incident,
// at the end of a chronological whole-read answer, past the 6,000 characters a stand-in keeps). Driven offline through the
// runner, the real gemini() adapter and a scripted model that reads as the questions ask.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sse } from "llm-large-files/testing";
import { evalCases, type EvalCase } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { describeFact, type Fact } from "../evals/lib/facts.js";
import { runCase } from "../evals/lib/runner.js";

type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown> }; functionResponse?: { name: string; response: Record<string, unknown> } };
type Body = { tools?: unknown; contents?: Array<{ role: string; parts: Part[] }> };

const usage = { promptTokenCount: 4_000, candidatesTokenCount: 20, totalTokenCount: 4_020 };
const say = (text: string) => sse([{ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: usage }]);
/** A reply to a part of a whole read, which is not streamed. */
const note = (text: string) => new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: usage }), { headers: { "content-type": "application/json" } });
const call = (name: string, args: Record<string, unknown>) => sse([{ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] }, finishReason: "STOP" }], usageMetadata: usage }]);

/** What the scripted model does first in each question: a whole read in Q1-Q3, a search in Q4 and Q5. */
const FIRST: Array<[string, Record<string, unknown>]> = [
  ["analyze_whole_document", { document_id: "diary-1", task: "List every unusual incident with its date, start, end and what happened." }],
  ["analyze_whole_document", { document_id: "contract-1", task: "Summarize the whole contract." }],
  ["analyze_whole_document", { document_id: "cleaning-1", task: "List every clause where the supplier pays or loses money." }],
  ["search_document", { document_id: "log-1", query: "disk usage" }],
  ["search_document", { document_id: "diary-1", query: "צינור" }],
];

/** Runs one arm with the scripted model; returns the bodies of the chat requests, by question. */
async function arm(evalCase: EvalCase) {
  const library = await evalLibrary();
  let question = 0;
  const firsts: Body[] = [];
  const fetch = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Body;
    const contents = body.contents ?? [];
    // A part of a whole read (no tools, no model turn): its notes name the question that read it.
    if (!body.tools && !contents.some((content) => content.role === "model")) {
      // As long as a whole read's answer is: a short one is never made a stand-in.
      const text = `WHOLE-READ-OF-Q${question}: ${"notes on this part of the file, with what it says. ".repeat(400)}`;
      return String(url).includes("streamGenerateContent") ? say(text) : note(text);
    }
    const last = contents.at(-1);
    if (last?.role === "user" && last.parts.some((part) => typeof part.text === "string")) {
      question++;
      firsts.push(body);
      const [name, args] = FIRST[question - 1]!;
      return call(name, args);
    }
    return say(`Answer ${question}.`);
  }) as typeof globalThis.fetch;
  const run = await runCase({ mode: "live", evalCase, model: "gemini-3.8-flash", library, cassettes: path.join(__dirname, "no-cassettes"), apiKey: "offline", fetch });
  return { run, firsts };
}

/** The whole-read results a request sends back, by the question that read them, and whether each is a stand-in. */
const wholeReads = (body: Body) => (body.contents ?? []).flatMap((content) => content.parts).flatMap((part) => (part.functionResponse?.name === "analyze_whole_document" ? [part.functionResponse.response] : []))
  .map((response) => ({ whole: response.dropped !== true && typeof response.answer === "string", of: /WHOLE-READ-OF-Q(\d)/.exec(JSON.stringify(response))?.[1], length: String(response.answer ?? "").length }));

describe("chat-five-questions (G56)", () => {
  it("Q5 asks what Q1's answer need not hold", { timeout: 60_000 }, async () => {
    const library = await evalLibrary();
    const control = evalCases(library.facts).find((one) => one.id === "chat-five-questions")!;
    const named = (facts: Fact[]) => facts.filter((fact) => !("language" in fact)).map(describeFact);
    const asked = new Set(named(control.turns[0]!.facts));
    expect(named(control.turns[4]!.facts).filter((fact) => asked.has(fact))).toEqual([]);
  });

  it("at Q5 the treatment holds Q1's whole read only as a stand-in; the control holds it whole", { timeout: 120_000 }, async () => {
    const library = await evalLibrary();
    const cases = evalCases(library.facts);
    const treated = await arm(cases.find((one) => one.id === "chat-five-questions-history")!);
    const control = await arm(cases.find((one) => one.id === "chat-five-questions")!);
    for (const { run } of [treated, control]) expect(run.questions.map((one) => one.error ?? "answered")).toEqual(Array(5).fill("answered"));
    // Every whole read of Q1-Q3 was made and answered.
    const full = wholeReads(control.firsts[4]!);
    expect(full.map(({ whole, of }) => ({ whole, of }))).toEqual([{ whole: true, of: "1" }, { whole: true, of: "2" }, { whole: true, of: "3" }]);
    // The treatment: Q2's and Q3's whole reads are the 2 newest and stay whole; Q1's is a stand-in,
    // which keeps only the start of the answer (its first 6,000 characters).
    const sent = wholeReads(treated.firsts[4]!);
    expect(sent.map(({ whole, of }) => ({ whole, of }))).toEqual([{ whole: false, of: "1" }, { whole: true, of: "2" }, { whole: true, of: "3" }]);
    expect(sent[0]!.length).toBeLessThan(full[0]!.length / 2);
  });
});
