import assert from "node:assert/strict";
import test from "node:test";
import { formatMulticredCivilDate, isMulticredCivilDate, multicredEndorsementRange, parseMulticredCivilDate } from "./multicred-civil-date";
import { formatMulticredGrossAmount, multicredMoneyInput } from "./multicred-presentation";

test("dedicated gross displays and edits cents exactly, even at the accepted upper bound", () => {
  for (const [value, expected] of [["0", "0,00"], ["0.29", "0,29"], ["2500.39", "2.500,39"], ["90071992547409.91", "90.071.992.547.409,91"]]) {
    assert.equal(formatMulticredGrossAmount(value), "R$\u00a0" + expected);
    assert.equal(multicredMoneyInput(value).replace(",", "."), value);
  }
  assert.equal(formatMulticredGrossAmount(null), "—");
  assert.equal(formatMulticredGrossAmount("NaN"), "—");
});

test("civil dates preserve the exact day without Date, UTC or local-time conversion", () => {
  for (const day of ["0001-01-01", "9999-12-31", "2000-02-29", "2024-02-29", "2026-01-01", "2026-12-31", "2018-11-04"]) {
    assert(isMulticredCivilDate(day));
    assert.equal(parseMulticredCivilDate(day), day);
    assert.equal(formatMulticredCivilDate(day), day.split("-").reverse().join("/"));
  }
  assert.equal(parseMulticredCivilDate(undefined), undefined);
  assert.equal(parseMulticredCivilDate(null), null);
  assert.equal(parseMulticredCivilDate(""), null);
  assert.equal(formatMulticredCivilDate(null), "—");
});

test("invalid, overflowing and timestamp inputs cannot become civil dates", () => {
  for (const value of ["0000-01-01", "10000-01-01", "1900-02-29", "2026-02-29", "2026-04-31", "2026-13-01", "2026-00-01", "2026-01-00", "2026-1-01", "2026-01-01T00:00:00Z", " 2026-01-01", "01/01/2026", false, 0, [], {}]) {
    assert.equal(isMulticredCivilDate(value), false);
    assert.throws(() => parseMulticredCivilDate(value));
  }
});

test("inclusive civil filters are independent from creation filters and reject inverted ranges", () => {
  assert.equal(multicredEndorsementRange(new URLSearchParams("period=30d&from=2026-01-01")), undefined);
  assert.deepEqual(multicredEndorsementRange(new URLSearchParams("endorsementFrom=2026-01-01")), { gte: "2026-01-01" });
  assert.deepEqual(multicredEndorsementRange(new URLSearchParams("endorsementTo=2026-12-31")), { lte: "2026-12-31" });
  assert.deepEqual(multicredEndorsementRange(new URLSearchParams("endorsementFrom=2026-01-01&endorsementTo=2026-01-01")), { gte: "2026-01-01", lte: "2026-01-01" });
  assert.throws(() => multicredEndorsementRange(new URLSearchParams("endorsementFrom=2026-01-02&endorsementTo=2026-01-01")));
  assert.throws(() => multicredEndorsementRange(new URLSearchParams("endorsementFrom=2026-02-30")));
});
