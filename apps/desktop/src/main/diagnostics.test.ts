import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  createLagMonitor,
  formatLagReport,
  formatUnhandledError,
  LagAggregator,
  LAG_WARN_THRESHOLD_MS,
} from "./diagnostics.js";

describe("LagAggregator", () => {
  it("reportInterval=0ならtickごとに報告する", () => {
    const agg = new LagAggregator(0);
    agg.record(10);
    const report = agg.takeReport();
    assert.notEqual(report, null);
    assert.equal(report!.ticks, 1);
    assert.equal(report!.slow, 0);
    assert.equal(report!.maxMs, 10);
    assert.equal(agg.takeReport(), null);
  });

  it("reportInterval=NならN tickごとに1本だけ返す", () => {
    const agg = new LagAggregator(3);
    agg.record(1);
    agg.record(2);
    assert.equal(agg.takeReport(), null);
    agg.record(3);
    const report = agg.takeReport();
    assert.notEqual(report, null);
    assert.equal(report!.ticks, 3);
    assert.equal(report!.maxMs, 3);
  });

  it("閾値以上の遅延をslowとして数える", () => {
    const agg = new LagAggregator(0);
    agg.record(LAG_WARN_THRESHOLD_MS - 1);
    agg.record(LAG_WARN_THRESHOLD_MS);
    agg.record(500);
    const report = agg.takeReport();
    assert.notEqual(report, null);
    assert.equal(report!.ticks, 3);
    assert.equal(report!.slow, 2);
    assert.equal(report!.maxMs, 500);
  });

  it("空ならtakeReportはnull", () => {
    const agg = new LagAggregator(1);
    assert.equal(agg.takeReport(), null);
  });
});

describe("formatLagReport", () => {
  it("1行に整形する", () => {
    const line = formatLagReport({ ticks: 10, slow: 2, maxMs: 123.4 });
    assert.equal(
      line,
      `eventLoop lag ticks=10 slow(>=${LAG_WARN_THRESHOLD_MS}ms)=2 maxMs=123`,
    );
  });
});

describe("createLagMonitor", () => {
  it("tickごとに実効遅延を集計してreportInterval秒ごとに出力する", () => {
    let now = 0;
    const lines: string[] = [];
    let tick: (() => void) | null = null;
    const monitor = createLagMonitor({
      intervalMs: 1000,
      reportInterval: 2,
      now: () => now,
      record: (msg) => lines.push(msg),
      setIntervalFn: (cb) => {
        tick = cb;
        return 1;
      },
      clearIntervalFn: () => {
        tick = null;
      },
    });
    monitor.start();
    assert.notEqual(tick, null);
    // tick1: 遅延0 → 報告まだ
    now += 1000;
    tick!();
    assert.equal(lines.length, 0);
    // tick2: 遅延500ms → 報告
    now += 1500;
    tick!();
    assert.equal(lines.length, 1);
    assert.equal(lines[0], "eventLoop lag ticks=2 slow(>=100ms)=1 maxMs=500");
    // stop後はhandleが解除される
    monitor.stop();
    assert.equal(tick, null);
  });

  it("負のずれは0として扱う", () => {
    let now = 0;
    const lines: string[] = [];
    let tick: (() => void) | null = null;
    const monitor = createLagMonitor({
      intervalMs: 1000,
      reportInterval: 0,
      now: () => now,
      record: (msg) => lines.push(msg),
      setIntervalFn: (cb) => {
        tick = cb;
        return 1;
      },
    });
    monitor.start();
    now += 500; // 間隔不足（負のずれ）
    tick!();
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("maxMs=0"));
    assert.ok(lines[0].includes("slow(>=100ms)=0"));
  });
});

describe("formatUnhandledError", () => {
  it("Errorはstackを返す", () => {
    const err = new Error("boom");
    assert.equal(formatUnhandledError(err), err.stack);
  });

  it("文字列はそのまま", () => {
    assert.equal(formatUnhandledError("oops"), "oops");
  });

  it("objectはJSON", () => {
    assert.equal(formatUnhandledError({ a: 1 }), '{"a":1}');
  });
});