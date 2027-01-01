import assert from "node:assert/strict";
import test from "node:test";

import { formatTimestamp, sanitizeLine } from "./logger";

// logger.ts のファイルパス・書込部分是 electron の app を使うため、
// ここでは純粋関数のサニタイズと書式のみテストする。
test("sanitizeLine removes newlines and control chars", () => {
  assert.equal(sanitizeLine("a\nb\r\n c"), "a b c");
  assert.equal(sanitizeLine("tab\there"), "tab here");
});

test("sanitizeLine truncates to MAX_LINE", () => {
  const long = "x".repeat(10000);
  assert.equal(sanitizeLine(long).length, 4000);
});

test("sanitizeLine trims surrounding whitespace", () => {
  assert.equal(sanitizeLine("  hello  "), "hello");
});

test("formatTimestamp has the expected shape", () => {
  const ts = formatTimestamp(new Date(2025, 0, 1, 12, 34, 56, 789));
  assert.match(ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  // JST固定オフセット: 2025-01-01 12:34 UTC => 21:34 JST
  assert.match(ts, /2025-01-01 21:34:56\.789/);
});
