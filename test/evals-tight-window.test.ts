// The tight-window case of 0.99.17 (E30.4, decisions 94 and 119; G58 of the 0.99.17 review): its
// requests pass half of the token limit, so that the A/B's arms for u10 (room_left) and u9 (the
// shrink order and the batch) send other bytes than the control. Driven offline through the runner
// and the real gemini() adapter, the model's turns those of Flash's recordings of the four
// single-question log cases the chat asks again (log-failover, log-deploy, log-disk, log-pay5031),
// in order, and the provider's count of each request taken as its bytes / 2.6 (the recordings run
// about 2.3 bytes a token: this counts fewer tokens than they would).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evalCases } from "../evals/cases.js";
import { evalLibrary } from "../evals/fixtures.js";
import { runCase } from "../evals/lib/runner.js";
import { resolveBudget } from "../src/budget.js";
import { ALL_UNITS_ON, type Units } from "../src/units.js";

const ROOT = path.join(__dirname, "..", "evals", "cassettes", "gemini-3.8-flash");
const BYTES_PER_TOKEN = 2.6;
type Recorded = { status: number; headers: Record<string, string>; chunks: string[] };
const take = (id: string, n: number) => readdirSync(path.join(ROOT, id)).filter((file) => /^\d{3}-/.test(file)).sort().slice(0, n).map((file) => (JSON.parse(readFileSync(path.join(ROOT, id, file), "utf8")) as { response: Recorded }).response);

async function drive(units: Units) {
  const library = await evalLibrary();
  const evalCase = evalCases(library.facts).find((one) => one.id === "log-tight-window")!;
  const script = [...take("log-failover", 3), ...take("log-deploy", 3), ...take("log-disk", 3), ...take("log-pay5031", 4)];
  const sent: Array<{ body: string; tokens: number }> = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    const tokens = Math.ceil(Buffer.byteLength(body) / BYTES_PER_TOKEN);
    sent.push({ body, tokens });
    const next = script.shift();
    if (!next) throw new Error(`no scripted response for request ${sent.length}`);
    const text = next.chunks.join("").replace(/"promptTokenCount":\s*\d+/g, `"promptTokenCount": ${tokens}`).replace(/"tokenCount":\s*\d+/g, `"tokenCount": ${tokens}`);
    return new Response(text, { status: next.status, headers: next.headers });
  }) as typeof globalThis.fetch;
  const run = await runCase({ mode: "live", evalCase, model: "gemini-3.8-flash", library, cassettes: path.join(__dirname, "no-cassettes"), apiKey: "offline", fetch, units });
  const budget = resolveBudget(evalCase.budget);
  return { run, sent, left: script.length, tokenLimit: budget.contextTokens - Math.floor(budget.reservedTokens / 2) };
}

describe("log-tight-window (G58)", () => {
  it("passes half of the token limit: tool results say room_left (u10), and u9 changes the requests", { timeout: 180_000 }, async () => {
    const on = await drive(ALL_UNITS_ON);
    expect(on.run.questions.map((one) => one.error ?? "answered")).toEqual(Array(4).fill("answered"));
    expect(on.left).toBe(0);
    // Row 119 / E30.4: the case crosses 50% of the token limit.
    expect(Math.max(...on.sent.map((one) => one.tokens))).toBeGreaterThan(0.5 * on.tokenLimit);
    expect(on.sent.some((one) => one.body.includes('"room_left"'))).toBe(true);
    // The arms: u10 off sends no room_left; u9 off sends other requests than every unit on.
    const noRoom = await drive({ ...ALL_UNITS_ON, u10: false });
    expect(noRoom.sent.some((one) => one.body.includes('"room_left"'))).toBe(false);
    const noPlan = await drive({ ...ALL_UNITS_ON, u9: false });
    expect(noPlan.sent.map((one) => one.body)).not.toEqual(on.sent.map((one) => one.body));
  });
});
