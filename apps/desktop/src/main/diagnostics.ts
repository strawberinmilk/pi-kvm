/**
 * 診断ログの計測ロジック（issue #65）。
 *
 * mainプロセスのイベントループ遅延（setIntervalの実効間隔のずれ）を集計し、
 * 一定間隔で1行にまとめて出力する。純粋関数＋注入可能なタイムソースで構成して
 * node:testから検証できるようにしている（Electronに依存しない）。
 *
 * 出力先はkvm-YYYY-MM-DD.logのscope "lag"。書き込みは間引き（集計）するので
 * ログ追加自体が固まりの原因にならない。
 */

/** setIntervalの基準間隔（ms）。1秒ごとに実効間隔を測る */
export const LAG_INTERVAL_MS = 1000;

/** 遅延の閾値（ms）。この超えを「遅延あり」として数える */
export const LAG_WARN_THRESHOLD_MS = 100;

/** 集計をログへ出す間隔（秒）。0で無効（毎回出す） */
export const LAG_REPORT_INTERVAL = 10;

/** 計1本のログ行にまとめる（件数・最大遅延を記録する） */
export interface LagReport {
  /** 計測したtick数 */
  ticks: number;
  /** 遅延が閾値以上だったtick数 */
  slow: number;
  /** 観測された最大遅延（ms） */
  maxMs: number;
}

/**
 * tick 1回分の遅延を受け取り、報告間隔ごとに LagReport を1本返す。
 * reportIntervalが0以下の場合はtickごとに返す。
 */
export class LagAggregator {
  private ticks = 0;
  private slow = 0;
  private maxMs = 0;
  private readonly reportInterval: number;

  constructor(reportInterval = LAG_REPORT_INTERVAL) {
    this.reportInterval = reportInterval;
  }

  /** 1 tick分の遅延（ms）を記録する */
  record(lagMs: number): void {
    this.ticks += 1;
    if (lagMs > this.maxMs) this.maxMs = lagMs;
    if (lagMs >= LAG_WARN_THRESHOLD_MS) this.slow += 1;
  }

  /**
   * 集計結果を1本取り出す（内部カウンタをリセット）。
   * 報告間隔（reportInterval tick）に1回到達するまでnullを返す。
   */
  takeReport(): LagReport | null {
    if (this.ticks === 0) return null;
    if (this.reportInterval > 0 && this.ticks < this.reportInterval) return null;
    const report: LagReport = { ticks: this.ticks, slow: this.slow, maxMs: this.maxMs };
    this.ticks = 0;
    this.slow = 0;
    this.maxMs = 0;
    return report;
  }
}

/** LagReportをログ1行分の文字列に整形する */
export function formatLagReport(report: LagReport): string {
  return (
    `eventLoop lag ticks=${report.ticks} slow(>=${LAG_WARN_THRESHOLD_MS}ms)=${report.slow} ` +
    `maxMs=${Math.round(report.maxMs)}`
  );
}

/**
 * イベントループ遅延の監視を作る。
 * intervalMsごとに1tick分を計測し、reportInterval秒ごとに集計行をrecordへ渡す。
 * 実測遅延 = 実効tick間隔 - intervalMs（0未満は0とする）。
 */
export interface LagMonitorOptions {
  intervalMs?: number;
  reportInterval?: number;
  /** 現在時刻（ms）。テスト注入用 */
  now: () => number;
  /** 集計行の出力先 */
  record: (message: string) => void;
  /** setInterval相当（テスト注入用） */
  setIntervalFn?: (cb: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

export interface LagMonitor {
  start(): void;
  stop(): void;
}

export function createLagMonitor(options: LagMonitorOptions): LagMonitor {
  const intervalMs = options.intervalMs ?? LAG_INTERVAL_MS;
  const aggregator = new LagAggregator(options.reportInterval ?? LAG_REPORT_INTERVAL);
  const setIntervalFn = options.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((h) => clearInterval(h as never));
  let handle: unknown = null;
  let lastTick = 0;

  return {
    start(): void {
      if (handle !== null) return;
      lastTick = options.now();
      handle = setIntervalFn(() => {
        const now = options.now();
        const lagMs = Math.max(0, now - lastTick - intervalMs);
        lastTick = now;
        aggregator.record(lagMs);
        const report = aggregator.takeReport();
        if (report !== null) options.record(formatLagReport(report));
      }, intervalMs);
    },
    stop(): void {
      if (handle !== null) {
        clearIntervalFn(handle);
        handle = null;
      }
    },
  };
}

/**
 * 未処理例外・rejectionの値をログ用の文字列に直す。
 * message行のみを使う（秘密情報を書かないための最小限の整形）。
 */
export function formatUnhandledError(value: unknown): string {
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}