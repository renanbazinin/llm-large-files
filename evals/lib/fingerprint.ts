// The fingerprint of the build (npm run eval:fingerprint): every cassette replayed leniently (its
// recorded model turns answered in order, whatever the request), with the hash and size of each
// request the build sends and a digest of what each question gave back (its events and its
// result). It needs no key. It proves a refactor: a change that is meant to send the same bytes
// and show the same text leaves the file as it is, and one that is not names the cases it moved.
// It says nothing of quality: the recorded turns answer other requests than those they were
// recorded for. The live runs and the strict replay judge that.
import { createHash } from "node:crypto";

/** What one cassette gives: each request as "hash:bytes", and one digest per question. */
export type CaseFingerprint = { requests: string[]; questions: string[] };

/** The fingerprint file: the cassettes by "model/case". */
export type Fingerprint = { about: string; cases: Record<string, CaseFingerprint> };

export const ABOUT = "Written by npm run eval:fingerprint -- --write. Each cassette replayed leniently: its requests as hash:bytes, and a digest of each question's events and result.";

/** Fields that differ from run to run: clock readings, waits and the run's random ID. */
const VOLATILE = new Set(["time", "ms", "delayMs", "runId"]);
/**
 * A hash of a fixture file's bytes, or the preview token made from it: the files are built again
 * at each run, and an archive (a workbook, a document) holds the time it was built.
 */
const ofFileBytes = (key: string, field: unknown): boolean => typeof field === "string" && ((key === "sha256" && /^[0-9a-f]{64}$/.test(field)) || (key === "version" && /^[0-9a-f]{16}$/.test(field)));

/**
 * A value as the digest reads it: the volatile fields left out, each request ID replaced by the
 * order in which it first appears (`ids`), and the keys of an object in order.
 */
export function stable(value: unknown, ids: Map<string, string> = new Map()): unknown {
  if (Array.isArray(value)) return value.map((item) => stable(item, ids));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const field = (value as Record<string, unknown>)[key];
    if (VOLATILE.has(key) || ofFileBytes(key, field)) continue;
    if (key === "requestId" && typeof field === "string") {
      if (!ids.has(field)) ids.set(field, `request-${ids.size + 1}`);
      out[key] = ids.get(field);
    } else out[key] = stable(field, ids);
  }
  return out;
}

/** What the digest of a question reads, one line each: its events in order, then what it gave back. */
export function questionLines(events: readonly unknown[], outcome: unknown): string[] {
  const ids = new Map<string, string>();
  return [...events.map((event) => JSON.stringify(stable(event, ids))), JSON.stringify(stable(outcome, ids))];
}

/** The digest of a question (`questionLines`). 16 hex characters. */
export function questionDigest(events: readonly unknown[], outcome: unknown): string {
  return createHash("sha256").update(questionLines(events, outcome).join("\n")).digest("hex").slice(0, 16);
}

/** The file's text: one line per cassette, in order, so that a diff names the cassettes that moved. */
export function fingerprintText(fingerprint: Fingerprint): string {
  const names = Object.keys(fingerprint.cases).sort();
  const lines = names.map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(fingerprint.cases[name])}`);
  return `{\n "about": ${JSON.stringify(fingerprint.about)},\n "cases": {\n${lines.join(",\n")}\n }\n}\n`;
}

/** Where two fingerprints differ, one line per cassette; none when they are the same. */
export function fingerprintDiff(kept: Fingerprint, now: Fingerprint): string[] {
  const out: string[] = [];
  for (const name of [...new Set([...Object.keys(kept.cases), ...Object.keys(now.cases)])].sort()) {
    const before = kept.cases[name];
    const after = now.cases[name];
    if (!before) out.push(`${name}: not in the kept fingerprint.`);
    else if (!after) out.push(`${name}: in the kept fingerprint, and not replayed now.`);
    else {
      const parts: string[] = [];
      const first = before.requests.findIndex((request, index) => request !== after.requests[index]);
      const at = first >= 0 ? first : before.requests.length < after.requests.length ? before.requests.length : -1;
      if (at >= 0) {
        const bytes = (request: string | undefined) => (request === undefined ? "none" : `${Number(request.split(":")[1]).toLocaleString("en-US")} bytes`);
        parts.push(`request ${at + 1} of ${before.requests.length} changed (${bytes(before.requests[at])} kept, ${bytes(after.requests[at])} now${before.requests.length !== after.requests.length ? `; ${after.requests.length} requests now` : ""})`);
      }
      const questions = before.questions.flatMap((digest, index) => (digest !== after.questions[index] ? [index + 1] : []));
      if (before.questions.length !== after.questions.length) parts.push(`${after.questions.length} questions now, ${before.questions.length} kept`);
      else if (questions.length) parts.push(`the events or result of question ${questions.join(", ")} changed`);
      if (parts.length) out.push(`${name}: ${parts.join("; ")}.`);
    }
  }
  return out;
}
