import fs from "node:fs";
import path from "node:path";

/**
 * メインプロセス側の簡易ファイルロガー。
 *
 * `userData/logs/kvm-YYYY-MM-DD.log` に1行1イベントを追記する。
 * 実機確認（フルスクリーン遷移・ポインタロック・グラブ状態・接続/切断）を
 * 後から確認できるようにするのが目的。
 *
 * 秘密情報の扱い:
 * - ログに書いてよいのは接続先・ポート・状態遷移などの運用人用情報のみ。
 * - トークン等の秘密情報は載せない。rendererからの書き込みもサニタイズを
 *   通してから記録する（改行・制御文字を除去し、1行 = 1イベントを保証する）。
 */

/** 1行の上限（これを超えた分は切り捨てる）。 */
const MAX_LINE = 4000;

export type Logger = {
  /** 1行1イベントで追記する。 */
  write(scope: string, message: string): void;
  /** 現在のログファイルの絶対パス。 */
  filePath(): string;
};

/** 改行・制御文字を除去して1行にする。 */
export function sanitizeLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  const control = /[\u0000-\u001f\u007f]/g;
  return value.replace(control, " ").replace(/ {2,}/g, " ").trim().slice(0, MAX_LINE);
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** JST基準の `YYYY-MM-DD HH:mm:ss.mmm`。実機確認は全てJST。 */
export function formatTimestamp(date = new Date()): string {
  const jst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return (
    `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())} ` +
    `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}:${pad(jst.getUTCSeconds())}.` +
    `${pad(jst.getUTCMilliseconds(), 3)}`
  );
}

export function createLogger(resolveUserDataDir: () => string): Logger {
  let currentDate = "";

  function fileFor(date: Date): string {
    const jst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
    const day = `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}`;
    const file = path.join(resolveUserDataDir(), "logs", `kvm-${day}.log`);
    if (day !== currentDate) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      currentDate = day;
    }
    return file;
  }

  function append(scope: string, message: string): void {
    const clean = sanitizeLine(message);
    if (!clean) return;
    try {
      const file = fileFor(new Date());
      fs.appendFileSync(file, `${formatTimestamp()} [${scope}] ${clean}\n`);
    } catch {
      // ログが原因で画面を壊さない。握り潰す。
    }
  }

  return {
    write: append,
    filePath(): string {
      return fileFor(new Date());
    },
  };
}
