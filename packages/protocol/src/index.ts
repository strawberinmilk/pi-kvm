/**
 * KVMメイン機アプリとPiデモンの間でやり取りするメッセージプロトコルの定義。
 * 詳細は親issue #1を参照。
 */

/** プロトコルのバージョン。互換性チェックに使う。 */
export const PROTOCOL_VERSION = 1;

/** マウスの相対移動イベント */
export interface MoveEvent {
  type: "move";
  dx: number;
  dy: number;
}

/** マウスクリックイベント */
export interface ClickEvent {
  type: "click";
  button: "left" | "right" | "middle";
}

/** キーボード入力イベント */
export interface KeyEvent {
  type: "key";
  key: string;
  pressed: boolean;
}

/** メイン機 → Piへ送る入力イベント */
export type InputEvent = MoveEvent | ClickEvent | KeyEvent;

/** プロトコルのヘッダ（JSON）を埋め込んだメッセージをエンコードする */
export function encodeEvent(event: InputEvent): string {
  return JSON.stringify({ v: PROTOCOL_VERSION, ...event });
}

/** メッセージをデコードし、入力イベントを検証して返す */
export function decodeEvent(raw: string): InputEvent {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("不正なメッセージ: オブジェクトではありません");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["v"] !== PROTOCOL_VERSION) {
    throw new Error(`サポート外のバージョンです: ${String(obj["v"])}`);
  }
  const type = obj["type"];
  switch (type) {
    case "move": {
      const dx = obj["dx"];
      const dy = obj["dy"];
      if (typeof dx !== "number" || typeof dy !== "number") {
        throw new Error("moveイベントのdx/dyが数値ではありません");
      }
      return { type: "move", dx, dy };
    }
    case "click": {
      const button = obj["button"];
      if (button !== "left" && button !== "right" && button !== "middle") {
        throw new Error("clickイベントのbuttonが不正です");
      }
      return { type: "click", button };
    }
    case "key": {
      const key = obj["key"];
      const pressed = obj["pressed"];
      if (typeof key !== "string" || typeof pressed !== "boolean") {
        throw new Error("keyイベントのkey/pressedが不正です");
      }
      return { type: "key", key, pressed };
    }
    default:
      throw new Error(`未知のイベント種別です: ${String(type)}`);
  }
}
