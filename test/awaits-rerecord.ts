// The tests that replay the recordings of evals/cassettes, parked until the recordings are made
// again. The model is now asked to cite with marks ("[[app.log:L1203]]"): every request of a
// question with documents changed, and the recorded answers cite in brackets ("(app.log L1203)"),
// which nothing reads any more. Until `npm run eval:record` has run on this build, a test that
// replays a recording cannot say anything of it: it is skipped, by name, with
// `describe.skipIf(AWAITS_RERECORD)` or `it.skipIf(AWAITS_RERECORD)`. Once the recordings are made
// again: set this to false, give each test its new counts, and delete this file when none skips.
export const AWAITS_RERECORD = true;
