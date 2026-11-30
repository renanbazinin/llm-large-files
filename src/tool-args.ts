// What the tools read of a model's arguments, shared by the tools of src/tools.ts and
// `read_document` (src/read-tool.ts). Moved out of src/tools.ts in 0.99.16 with no change of a byte.

/** The `document_id` argument, as every tool declares it. */
export const documentId = { type: "string" as const, description: "The document_id from the file's card." };

/** A whole number the model gave (as a number or as text), clamped to `min`..`max`; `fallback` when it gave none. */
export function integer(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  // The fallback is clamped too: a default end line must not point past the end of the file.
  return Math.min(max, Math.max(min, Math.trunc(Number.isFinite(number) ? number : fallback)));
}
