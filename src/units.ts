// The switches of 0.99.16's prompt units (CIT-15, decision 82): each change to the bytes the model
// is sent belongs to one unit, and each unit can be turned off for one question, so that the live
// A/B can build the request of 0.99.15 with any unit taken back. With every unit off, the requests
// are those of 0.99.15, byte for byte. Internal: the option is keyed by a registered symbol, as
// `PREPARED_HERE` is, and is in no public type. The switches are deleted after the A/B.
//
//   u1  the citation request (EVIDENCE_LINE, INLINE_CITATION_LINE, INLINE_TABLES_LINE's row
//       sentence, FINAL_ANSWER_*, aggregate_table's cite sentence and `cite` field, the cite line
//       over searched files)
//   u2  workbook presentation (CIT-11: "Row R:" without "N|", read_document's sheet and rows,
//       OLD-ROUNDS). Never on without u1.
//   u3  locator fields in tool results (CIT-12) and the not-read words of search notes
//   u4  whole-read notes (CIT-13) and the not-read words of whole reads
//   u6  frame marks on cards and parts, rows marked by a keyword search
//   u7  decision 56: aggregate_table declared only for files that hold a table
//
// 0.99.17 adds six (decision 118, E29). With them off, the requests are those of the 0.99.16 build
// (`UNITS_0_99_16`), byte for byte:
//
//   u8  read_document sized to the room left (E7), and the past-the-end refusal's sentence on
//       negative lines (E27)
//   u9  planning and shrinking: stored rounds planned at stand-in size (E3), cards counted and
//       shortened (E4), the shrink order and the batch (E5)
//   u10 room_left in tool results (E5)
//   u11 removed files: stand-ins for stored calls of unplanned documents (E11), forgotten answers (E10)
//   u12 citations in history (E13, E14). Its workbook branch also follows u1 (`rewritesWorkbookRows`):
//       with u1 off it does nothing, and u12 on with u1 off is not an error.
//   u13 the attachments line (E17)

/** The key of the units option on `AskOptions`, `PrepareOptions` and `ToolOptions`. Not exported from an entry point. */
export const UNITS = Symbol.for("llm-large-files.units");

/** The units, in order. There is no u5 (the source numbers of CIT-14, removed). */
export const UNIT_NAMES = ["u1", "u2", "u3", "u4", "u6", "u7", "u8", "u9", "u10", "u11", "u12", "u13"] as const;

export type UnitName = (typeof UNIT_NAMES)[number];

/** Which units are on: every one is named. */
export type Units = Readonly<Record<UnitName, boolean>>;

/** Every unit on: what a question gets when the option is not given. */
export const ALL_UNITS_ON: Units = Object.freeze({ u1: true, u2: true, u3: true, u4: true, u6: true, u7: true, u8: true, u9: true, u10: true, u11: true, u12: true, u13: true });

/** Every unit off: the requests of 0.99.15. */
export const ALL_UNITS_OFF: Units = Object.freeze({ u1: false, u2: false, u3: false, u4: false, u6: false, u7: false, u8: false, u9: false, u10: false, u11: false, u12: false, u13: false });

/** The units 0.99.16 had: a cassette it recorded names in `unitsOff` only those it turned off. */
export const UNIT_NAMES_0_99_16 = ["u1", "u2", "u3", "u4", "u6", "u7"] as const satisfies readonly UnitName[];

/** The units of the 0.99.16 build: its own on, those of 0.99.17 off. */
export const UNITS_0_99_16: Units = Object.freeze({ ...ALL_UNITS_OFF, u1: true, u2: true, u3: true, u4: true, u6: true, u7: true });

/** Whether u12 rewrites a workbook row of history to the current form: only with u1 on too. */
export const rewritesWorkbookRows = (units: Units): boolean => units.u12 && units.u1;

const isUnitName = (name: string): name is UnitName => (UNIT_NAMES as readonly string[]).includes(name);

/**
 * The units a value of the option asks for: undefined is every unit on; an object names the units
 * it turns on or off, and the others stay on. A name that is not a unit, a value that is not true
 * or false, or u2 on with u1 off is a TypeError. u12 on with u1 off is not: only its workbook
 * branch needs u1, and it does nothing without it.
 */
export function resolveUnits(given: unknown): Units {
  if (given === undefined) return ALL_UNITS_ON;
  if (typeof given !== "object" || given === null || Array.isArray(given)) {
    throw new TypeError(`The units option must be an object such as { u2: false } (got ${given === null ? "null" : Array.isArray(given) ? "an array" : typeof given}).`);
  }
  const units: Record<UnitName, boolean> = { ...ALL_UNITS_ON };
  for (const [name, value] of Object.entries(given)) {
    if (!isUnitName(name)) throw new TypeError(`The units option names ${JSON.stringify(name)}, which is not a unit. The units are ${UNIT_NAMES.join(", ")}.`);
    if (typeof value !== "boolean") throw new TypeError(`The units option's ${name} must be true or false (got ${typeof value}).`);
    units[name] = value;
  }
  if (units.u2 && !units.u1) throw new TypeError("The units option turns u2 (workbook presentation) on with u1 (the citation request) off: u2 never goes without u1.");
  return Object.freeze(units);
}

/** The units of a call's options (`options[UNITS]`), checked: every unit on when the option is not there. */
export function unitsOf(options: object | null | undefined): Units {
  return resolveUnits(options == null ? undefined : (options as { [UNITS]?: unknown })[UNITS]);
}

/** `options` with the units option set, for a call made with options built by hand. */
export function withUnits<T extends object>(options: T, units: Units): T & { [UNITS]: Units } {
  return { ...options, [UNITS]: units };
}

/**
 * The units with those of `list` off, for the evals' `--units-off`: "all", or names separated by
 * commas ("u2,u6"); "" or "none" turns none off. An unknown name, or a list that leaves u2 on with u1
 * off, is a TypeError.
 */
export function unitsOff(list: string | readonly string[]): Units {
  const names = (typeof list === "string" ? list.split(",") : [...list]).map((name) => name.trim().toLowerCase()).filter((name) => name && name !== "none");
  if (names.includes("all")) return ALL_UNITS_OFF;
  const off: Partial<Record<UnitName, boolean>> = {};
  for (const name of names) {
    if (!isUnitName(name)) throw new TypeError(`--units-off names ${JSON.stringify(name)}, which is not a unit. The units are ${UNIT_NAMES.join(", ")}, or "all".`);
    off[name] = false;
  }
  return resolveUnits(off);
}

/** The names of the units that are off, in order: what a run's results record. */
export const offUnits = (units: Units): UnitName[] => UNIT_NAMES.filter((name) => !units[name]);
