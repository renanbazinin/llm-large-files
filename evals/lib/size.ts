// The offline size of what is sent (0.99.16, CIT-16, decision 87): the recorded model turns replayed
// leniently (`RunCaseOptions.lenient`) with this build's requests (the treatment), against the
// requests each cassette recorded (the control: 0.99.15's). The input gate reads it: per model, the
// bytes of the requests over every recorded trajectory at most 3% above the recorded ones. A
// cassette keeps the hash and the bytes of each request, not its body: so the gate counts bytes.
import { createHash } from "node:crypto";
import { estimateTokens } from "../../src/text.js";
import type { CallRun } from "./runner.js";

/** One request as the size mode measures it: the hash of its normalized body, its bytes, and, for a body at hand, the library's token estimate of it. */
export type SizedRequest = { hash: string; bytes: number; tokens?: number };

/** One case on one model: as its cassette recorded it, or replayed leniently with this build. */
export type ArmRun = {
  model: string;
  case: string;
  requests: SizedRequest[];
  /** The tool calls of every question, in order. */
  calls: CallRun[];
  /** Errors of its questions (a recording with no request left, a thrown error). */
  errors: string[];
};

/** The size of a request body: its bytes, and the token estimate of its JSON. */
export function sizeOf(body: unknown, bytes?: number): SizedRequest & { tokens: number } {
  const text = typeof body === "string" ? body : JSON.stringify(body) ?? "";
  return { hash: createHash("sha256").update(text).digest("hex").slice(0, 16), bytes: bytes ?? Buffer.byteLength(text), tokens: estimateTokens(text) };
}

/** A case compared across the two arms. */
export type CaseSize = {
  model: string;
  case: string;
  control: { bytes: number; requests: number };
  treatment: { bytes: number; requests: number };
  /** Treatment over control, in bytes, in percent. */
  change: number;
  /** Requests of the treatment whose hash differs from the control's at the same place. */
  changedRequests: number;
  /** Tool results of recorded calls that are an error with the treatment and were not with the control. */
  newErrors: Array<{ call: number; tool: string; args: Record<string, unknown>; error: string }>;
  errors: string[];
};

/** The comparison of one model: the bytes of its requests in each arm. */
export type ModelSize = { model: string; control: number; treatment: number; change: number; met: boolean; cases: number; over: CaseSize[] };

export type SizeReport = { limit: number; models: ModelSize[]; cases: CaseSize[] };

const total = (requests: SizedRequest[]) => requests.reduce((sum, request) => sum + request.bytes, 0);
const percent = (from: number, to: number) => (from ? (to / from - 1) * 100 : 0);

/** The size report of the two arms, case by case (matched by model and case), the gate at `limit` percent per model. */
export function compareArms(control: ArmRun[], treatment: ArmRun[], limit = 3): SizeReport {
  const cases: CaseSize[] = [];
  for (const before of control) {
    const after = treatment.find((run) => run.model === before.model && run.case === before.case);
    if (!after) continue;
    const newErrors: CaseSize["newErrors"] = [];
    for (const [index, call] of before.calls.entries()) {
      const now = after.calls[index];
      if (call.outcome !== "error" && now?.outcome === "error") newErrors.push({ call: index + 1, tool: now.tool, args: now.args, error: now.error ?? "" });
    }
    const control = { bytes: total(before.requests), requests: before.requests.length };
    const treated = { bytes: total(after.requests), requests: after.requests.length };
    cases.push({
      model: before.model,
      case: before.case,
      control,
      treatment: treated,
      change: percent(control.bytes, treated.bytes),
      changedRequests: after.requests.filter((request, index) => request.hash !== before.requests[index]?.hash).length,
      newErrors,
      errors: [...new Set([...before.errors, ...after.errors])],
    });
  }
  const models = [...new Set(cases.map((one) => one.model))].sort().map((model): ModelSize => {
    const own = cases.filter((one) => one.model === model);
    const before = own.reduce((sum, one) => sum + one.control.bytes, 0);
    const after = own.reduce((sum, one) => sum + one.treatment.bytes, 0);
    const change = percent(before, after);
    return { model, control: before, treatment: after, change, met: change <= limit, cases: own.length, over: own.filter((one) => one.change > limit).sort((left, right) => right.change - left.change) };
  });
  return { limit, models, cases };
}

/** What fails the size check: a model over the limit, an error. */
export function sizeProblems(report: SizeReport): string[] {
  const problems: string[] = [];
  for (const model of report.models) if (!model.met) problems.push(`${model.model}: request bytes ${model.change >= 0 ? "+" : ""}${model.change.toFixed(2)}% against the recording, over +${report.limit}%.`);
  for (const one of report.cases) for (const error of one.errors) problems.push(`${one.model}/${one.case}: ${error}`);
  return problems;
}

const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
const count = (value: number) => value.toLocaleString("en-US");
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** The size report as Markdown: the gate per model, the cases over the limit, new tool errors, and every case. */
export function sizeMarkdown(report: SizeReport, title = "Offline size replay"): string {
  const lines = [`# ${title}`, "", "The recorded model turns of each cassette, replayed leniently with this build's requests (the treatment), against the requests the cassette recorded (the control). The size is the bytes of each request body, summed over the case.", ""];
  lines.push("## Gate", "", `| Model | Cases | Control | Treatment | Change | At most +${report.limit}% |`, "| --- | --- | --- | --- | --- | --- |");
  for (const model of report.models) lines.push(`| ${model.model} | ${model.cases} | ${count(model.control)} | ${count(model.treatment)} | ${signed(model.change)} | ${model.met ? "yes" : "no ✗"} |`);
  const over = report.models.flatMap((model) => model.over);
  lines.push("", `## Cases over +${report.limit}%`, "", over.length ? over.map((one) => `- ${one.model}/${one.case}: ${signed(one.change)} (${count(one.control.bytes)} → ${count(one.treatment.bytes)}). Explain it.`).join("\n") : "None.");
  const errors = report.cases.filter((one) => one.newErrors.length);
  lines.push("", "## Recorded calls that now return an error", "", errors.length ? errors.flatMap((one) => one.newErrors.map((error) => `- ${one.model}/${one.case}, call ${error.call}: ${error.tool} ${cell(JSON.stringify(error.args))}: ${cell(error.error.slice(0, 200))}`)).join("\n") : "None.");
  const problems = report.cases.filter((one) => one.errors.length);
  if (problems.length) lines.push("", "## Problems", "", ...problems.map((one) => `- ${one.model}/${one.case}: ${one.errors.map(cell).join("; ")}`));
  lines.push("", "## Every case", "", "| Model | Case | Requests | Changed | Control | Treatment | Change |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const one of report.cases) lines.push(`| ${one.model} | ${one.case} | ${one.treatment.requests} | ${one.changedRequests} | ${count(one.control.bytes)} | ${count(one.treatment.bytes)} | ${signed(one.change)} |`);
  return `${lines.join("\n")}\n`;
}
