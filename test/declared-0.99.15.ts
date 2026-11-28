// The tool parameters 0.99.15 declares (decision 32), for the tests that compare a request with one
// recorded by an older version: they take these parameters out of each declaration of a body, so
// every other byte must still be the old one. Only parameters are taken out; a changed description
// still shows as a difference.

/** The parameters declared in 0.99.15, by tool. */
export const DECLARED_IN_0_99_15: Readonly<Record<string, readonly string[]>> = {
  search_document: ["include_prefixed"],
  aggregate_table: ["include_total_rows", "show_rows", "join_pages", "date_order"],
};

/**
 * `body` (a request as JSON, or already parsed) without the parameters of `DECLARED_IN_0_99_15`, in
 * every tool declaration it holds (`{ name, parameters: { properties } }`, whatever the adapter's
 * shape around it). Key order is kept, so `JSON.stringify` of the result gives the old bytes.
 */
export function withoutDeclaredIn09915(body: string | unknown): unknown {
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const object = value as { name?: unknown; parameters?: { properties?: Record<string, unknown> } };
    const added = typeof object.name === "string" ? DECLARED_IN_0_99_15[object.name] : undefined;
    if (added && object.parameters?.properties) for (const key of added) delete object.parameters.properties[key];
    Object.values(object).forEach(walk);
  };
  const parsed: unknown = typeof body === "string" ? JSON.parse(body) : structuredClone(body);
  walk(parsed);
  return parsed;
}
