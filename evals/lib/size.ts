// The offline size of what is sent (0.99.16, CIT-16, decision 87): the recorded model turns replayed
// leniently (`RunCaseOptions.lenient`), once with the requests of 0.99.15 (every unit off) and once
// with this build's, each request body measured. The input gate reads it: per model, the estimated
// input over every recorded trajectory at most 3% above 0.99.15's. Also the hybrid bodies, each one
// unit away from the control, hashed for the live run's attribution.
import { createHash } from "node:crypto";
import { estimateTokens } from "../../src/text.js";
import { ALL_UNITS_OFF, ALL_UNITS_ON, UNIT_NAMES, type UnitName, type Units } from "../../src/units.js";
import type { CallRun } from "./runner.js";

/** One request as the size mode measures it: the hash of its normalized body, its bytes, and the library's token estimate of the body. */
export type SizedRequest = { hash: string; bytes: number; tokens: number };

/** One case on one model, replayed with one set of units. */
export type ArmRun = {
  model: string;
  case: string;
  requests: SizedRequest[];
  /** The tool calls of every question, in order. */
  calls: CallRun[];
  /** Errors of its questions (a recording with no request left, a thrown error). */
  errors: string[];
  /** The hashes the cassette recorded, in order. */
  recorded: string[];
};

/** The size of a request body: its bytes, and the token estimate of its JSON. */
export function sizeOf(body: unknown, bytes?: number): SizedRequest {
  const text = typeof body === "string" ? body : JSON.stringify(body) ?? "";
  return { hash: createHash("sha256").update(text).digest("hex").slice(0, 16), bytes: bytes ?? Buffer.byteLength(text), tokens: estimateTokens(text) };
}

/** A case compared across the two arms. */
export type CaseSize = {
  model: string;
  case: string;
  control: { tokens: number; bytes: number; requests: number };
  treatment: { tokens: number; bytes: number; requests: number };
  /** Treatment over control, in percent. */
  change: number;
  /** Requests of the treatment whose hash differs from the control's at the same place. */
  changedRequests: number;
  /** Tool results of recorded calls that are an error with the treatment and were not with the control. */
  newErrors: Array<{ call: number; tool: string; args: Record<string, unknown>; error: string }>;
  /** The control's requests that are not the recorded ones: the control is not 0.99.15's bytes. */
  controlDrift: number;
  errors: string[];
};

/** The comparison of one model. */
export type ModelSize = { model: string; control: number; treatment: number; change: number; met: boolean; cases: number; over: CaseSize[] };

export type SizeReport = { units: { control: UnitName[]; treatment: UnitName[] }; limit: number; models: ModelSize[]; cases: CaseSize[] };

const total = (requests: SizedRequest[], key: "tokens" | "bytes") => requests.reduce((sum, request) => sum + request[key], 0);
const percent = (from: number, to: number) => (from ? (to / from - 1) * 100 : 0);

/** The size report of the two arms, case by case (matched by model and case), the gate at `limit` percent per model. */
export function compareArms(control: ArmRun[], treatment: ArmRun[], units: SizeReport["units"], limit = 3): SizeReport {
  const cases: CaseSize[] = [];
  for (const before of control) {
    const after = treatment.find((run) => run.model === before.model && run.case === before.case);
    if (!after) continue;
    const newErrors: CaseSize["newErrors"] = [];
    for (const [index, call] of before.calls.entries()) {
      const now = after.calls[index];
      if (call.outcome !== "error" && now?.outcome === "error") newErrors.push({ call: index + 1, tool: now.tool, args: now.args, error: now.error ?? "" });
    }
    const control = { tokens: total(before.requests, "tokens"), bytes: total(before.requests, "bytes"), requests: before.requests.length };
    const treated = { tokens: total(after.requests, "tokens"), bytes: total(after.requests, "bytes"), requests: after.requests.length };
    cases.push({
      model: before.model,
      case: before.case,
      control,
      treatment: treated,
      change: percent(control.tokens, treated.tokens),
      changedRequests: after.requests.filter((request, index) => request.hash !== before.requests[index]?.hash).length,
      newErrors,
      controlDrift: before.requests.filter((request, index) => request.hash !== before.recorded[index]).length + Math.max(0, before.recorded.length - before.requests.length),
      errors: [...new Set([...before.errors, ...after.errors])],
    });
  }
  const models = [...new Set(cases.map((one) => one.model))].sort().map((model): ModelSize => {
    const own = cases.filter((one) => one.model === model);
    const before = own.reduce((sum, one) => sum + one.control.tokens, 0);
    const after = own.reduce((sum, one) => sum + one.treatment.tokens, 0);
    const change = percent(before, after);
    return { model, control: before, treatment: after, change, met: change <= limit, cases: own.length, over: own.filter((one) => one.change > limit).sort((left, right) => right.change - left.change) };
  });
  return { units, limit, models, cases };
}

/** What fails the size check: a model over the limit, an error, a control that is not the recording. */
export function sizeProblems(report: SizeReport): string[] {
  const problems: string[] = [];
  for (const model of report.models) if (!model.met) problems.push(`${model.model}: estimated input ${model.change >= 0 ? "+" : ""}${model.change.toFixed(2)}% against 0.99.15, over +${report.limit}%.`);
  for (const one of report.cases) {
    for (const error of one.errors) problems.push(`${one.model}/${one.case}: ${error}`);
    if (one.controlDrift) problems.push(`${one.model}/${one.case}: ${one.controlDrift} requests of the control (every unit off) are not the recorded ones: the control is not 0.99.15's bytes.`);
  }
  return problems;
}

const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
const count = (value: number) => value.toLocaleString("en-US");
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const named = (units: UnitName[]) => (units.length ? units.join(", ") : "none");

/** The size report as Markdown: the gate per model, the cases over the limit, new tool errors, and every case. */
export function sizeMarkdown(report: SizeReport, title = "Offline size replay"): string {
  const lines = [`# ${title}`, "", `The recorded model turns of each cassette, replayed leniently: the control with units off ${named(report.units.control)}, the treatment with units off ${named(report.units.treatment)}. Estimated input is the library's token estimate of each request body (estimateTokens of its JSON), summed over the case.`, ""];
  lines.push("## Gate", "", `| Model | Cases | Control | Treatment | Change | At most +${report.limit}% |`, "| --- | --- | --- | --- | --- | --- |");
  for (const model of report.models) lines.push(`| ${model.model} | ${model.cases} | ${count(model.control)} | ${count(model.treatment)} | ${signed(model.change)} | ${model.met ? "yes" : "no ✗"} |`);
  const over = report.models.flatMap((model) => model.over);
  lines.push("", `## Cases over +${report.limit}%`, "", over.length ? over.map((one) => `- ${one.model}/${one.case}: ${signed(one.change)} (${count(one.control.tokens)} → ${count(one.treatment.tokens)}). Explain it.`).join("\n") : "None.");
  const errors = report.cases.filter((one) => one.newErrors.length);
  lines.push("", "## Recorded calls that now return an error", "", errors.length ? errors.flatMap((one) => one.newErrors.map((error) => `- ${one.model}/${one.case}, call ${error.call}: ${error.tool} ${cell(JSON.stringify(error.args))}: ${cell(error.error.slice(0, 200))}`)).join("\n") : "None.");
  const problems = report.cases.filter((one) => one.errors.length || one.controlDrift);
  if (problems.length) lines.push("", "## Problems", "", ...problems.map((one) => `- ${one.model}/${one.case}: ${[...one.errors, ...(one.controlDrift ? [`${one.controlDrift} control requests differ from the recording`] : [])].map(cell).join("; ")}`));
  lines.push("", "## Every case", "", "| Model | Case | Requests | Changed | Control | Treatment | Change |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const one of report.cases) lines.push(`| ${one.model} | ${one.case} | ${one.treatment.requests} | ${one.changedRequests} | ${count(one.control.tokens)} | ${count(one.treatment.tokens)} | ${signed(one.change)} |`);
  return `${lines.join("\n")}\n`;
}

/**
 * The arms of the hybrid bodies (0.99.16, for the live run's attribution): the control (every unit
 * off), each unit alone on top of it ("+u3"; u2 comes with u1, as it never goes without it), each
 * unit taken out of every unit on ("-u3"; taking out u1 takes out u2), and every unit on. Each arm is
 * one unit away from the control or from every unit on.
 */
export function hybridArms(): Array<{ name: string; units: Units }> {
  const arms: Array<{ name: string; units: Units }> = [{ name: "control", units: ALL_UNITS_OFF }];
  for (const unit of UNIT_NAMES) arms.push({ name: `+${unit}`, units: Object.freeze({ ...ALL_UNITS_OFF, [unit]: true, ...(unit === "u2" ? { u1: true } : {}) }) });
  for (const unit of UNIT_NAMES) arms.push({ name: `-${unit}`, units: Object.freeze({ ...ALL_UNITS_ON, [unit]: false, ...(unit === "u1" ? { u2: false } : {}) }) });
  arms.push({ name: "all", units: ALL_UNITS_ON });
  return arms;
}

/** The hybrid bodies of every case: for each arm, each request's hash, bytes and tokens; and for each arm, the cassettes whose requests differ from the control's. */
export type HybridReport = {
  arms: Record<string, UnitName[]>;
  /** For each arm but the control, the cassettes ("model/case") with a request that is not the control's. */
  scope: Record<string, string[]>;
  cases: Array<{ model: string; case: string; arms: Record<string, { tokens: number; requests: SizedRequest[]; errors?: string[] }> }>;
};

export function hybridReport(arms: Array<{ name: string; units: Units }>, runs: Map<string, ArmRun[]>): HybridReport {
  const off = (units: Units) => UNIT_NAMES.filter((unit) => !units[unit]);
  const control = runs.get("control") ?? [];
  const cases: HybridReport["cases"] = control.map((base) => ({
    model: base.model,
    case: base.case,
    arms: Object.fromEntries(arms.map(({ name }) => {
      const run = runs.get(name)?.find((one) => one.model === base.model && one.case === base.case);
      return [name, { tokens: total(run?.requests ?? [], "tokens"), requests: run?.requests ?? [], ...(run?.errors.length ? { errors: run.errors } : {}) }];
    })),
  }));
  const scope: Record<string, string[]> = {};
  for (const { name } of arms) {
    if (name === "control") continue;
    scope[name] = cases.filter((one) => {
      const before = one.arms.control!.requests;
      const after = one.arms[name]!.requests;
      return before.length !== after.length || after.some((request, index) => request.hash !== before[index]!.hash);
    }).map((one) => `${one.model}/${one.case}`);
  }
  return { arms: Object.fromEntries(arms.map(({ name, units }) => [name, off(units)])), scope, cases };
}
