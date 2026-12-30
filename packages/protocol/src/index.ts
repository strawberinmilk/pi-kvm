/**
 * KVMメイン機アプリとPiデモンの間でやり取りするバイナリフレームプロトコル（issue #3）。
 *
 * フレーム形式: [version u8][type u8][length u16 BE][payload]
 * - versionは PROTOCOL_VERSION（現行は1）
 * - lengthはpayloadのバイト数（上限1024バイト）
 *
 * 詳細は親issue #1を参照。
 */

/** プロトコルのバージョン。互換性チェックに使う。 */
export const PROTOCOL_VERSION = 1;

/** フレームヘッダの長さ（version + type + length）。 */
export const HEADER_LENGTH = 4;

/** payloadの上限長（バイト）。 */
export const MAX_PAYLOAD_LENGTH = 1024;

/** キーボードHIDレポートの長さ（バイト）。 */
export const KBD_REPORT_LENGTH = 8;

/** 相対座標マウスHIDレポートの長さ（バイト）。 */
export const MOUSE_REPORT_LENGTH = 6;

/** フレーム種別。 */
export const enum MessageType {
  HELLO = 0x01,
  HELLO_OK = 0x02,
  KBD = 0x03,
  MOUSE_REL = 0x04,
  PING = 0x05,
  PONG = 0x06,
  RELEASE_ALL = 0x07,
  STATUS = 0x08,
  ERROR = 0x09,
}

/** マウスレポートのボタンbitmask。 */
export const enum MouseButton {
  LEFT = 0x01,
  RIGHT = 0x02,
  MIDDLE = 0x04,
  BACK = 0x08,
  FORWARD = 0x10,
}

/** プロトコルに違反するデータを受けたときの例外。 */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** デコード済みの1フレーム。 */
export interface Frame {
  type: MessageType;
  payload: Uint8Array;
}

/** キーボードHIDレポート（8バイト）。 */
export interface KbdReport {
  /** modifierビットフィールド（LeftCtrl=0x01, LeftShift=0x02, ...） */
  modifier: number;
  /** 最大6つのHID usageコード */
  usages: number[];
}

/** 相対座標マウスHIDレポート（6バイト）。 */
export interface MouseReport {
  /** ボタンbitmask（MouseButton参照） */
  buttons: number;
  /** X方向の移動量（-32767..32767） */
  dx: number;
  /** Y方向の移動量（-32767..32767） */
  dy: number;
  /** ホイール量（int8） */
  wheel: number;
}

const KNOWN_TYPES = new Set<number>([
  MessageType.HELLO,
  MessageType.HELLO_OK,
  MessageType.KBD,
  MessageType.MOUSE_REL,
  MessageType.PING,
  MessageType.PONG,
  MessageType.RELEASE_ALL,
  MessageType.STATUS,
  MessageType.ERROR,
]);

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** フレームをエンコードする（header + payload）。 */
export function encodeFrame(type: MessageType, payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_PAYLOAD_LENGTH) {
    throw new ProtocolError(
      `payloadが上限(${MAX_PAYLOAD_LENGTH}バイト)を超えています: ${payload.length}バイト`
    );
  }
  const frame = new Uint8Array(HEADER_LENGTH + payload.length);
  const view = new DataView(frame.buffer);
  view.setUint8(0, PROTOCOL_VERSION);
  view.setUint8(1, type);
  view.setUint16(2, payload.length, false); // BE
  frame.set(payload, HEADER_LENGTH);
  return frame;
}

/** 完全な1フレームをデコードする。不正なら ProtocolError。 */
export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes.length < HEADER_LENGTH) {
    throw new ProtocolError("フレームがヘッダ未満です");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  const type = view.getUint8(1);
  const length = view.getUint16(2, false); // BE
  if (version !== PROTOCOL_VERSION) {
    throw new ProtocolError(`サポート外のバージョンです: ${version}`);
  }
  if (length > MAX_PAYLOAD_LENGTH) {
    throw new ProtocolError(`payload長が上限を超えています: ${length}`);
  }
  if (!KNOWN_TYPES.has(type)) {
    throw new ProtocolError(`未知のフレーム種別です: 0x${type.toString(16).padStart(2, "0")}`);
  }
  if (bytes.length < HEADER_LENGTH + length) {
    throw new ProtocolError("フレームの途中で切れています");
  }
  return { type, payload: bytes.slice(HEADER_LENGTH, HEADER_LENGTH + length) };
}

/** TCPストリームからフレームを取り出す增量パーサ。途中で切れたフレームは内部に保持する。 */
export class StreamParser {
  private buffer: Uint8Array = new Uint8Array(0);

  /**
   * データを受け取り、完成したフレームのリストを返す。
   * 不正フレームなら ProtocolError、未完なら配列に含めない。
   */
  feed(chunk: Uint8Array): Frame[] {
    const combined = new Uint8Array(this.buffer.length + chunk.length);
    combined.set(this.buffer);
    combined.set(chunk, this.buffer.length);
    const frames: Frame[] = [];
    let offset = 0;
    for (;;) {
      if (combined.length - offset < HEADER_LENGTH) break;
      const view = new DataView(combined.buffer, offset);
      const version = view.getUint8(0);
      const type = view.getUint8(1);
      const length = view.getUint16(2, false); // BE
      if (version !== PROTOCOL_VERSION) {
        throw new ProtocolError(`サポート外のバージョンです: ${version}`);
      }
      if (length > MAX_PAYLOAD_LENGTH) {
        throw new ProtocolError(`payload長が上限を超えています: ${length}`);
      }
      if (!KNOWN_TYPES.has(type)) {
        throw new ProtocolError(`未知のフレーム種別です: 0x${type.toString(16).padStart(2, "0")}`);
      }
      if (combined.length - offset - HEADER_LENGTH < length) break;
      const payload = combined.slice(offset + HEADER_LENGTH, offset + HEADER_LENGTH + length);
      frames.push({ type, payload });
      offset += HEADER_LENGTH + length;
    }
    this.buffer = combined.slice(offset);
    return frames;
  }
}

/** 認証状態の管理。HELLO_OKの確認までHIDフレーム（KBD/MOUSE_REL）を受け付けない。 */
export class AuthGuard {
  private authenticated = false;

  /** 認証済みかどうか。 */
  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  /** HELLO_OK受信時に呼ぶ。 */
  markHelloOk(): void {
    this.authenticated = true;
  }

  /** 受け取るフレームを検査する。未認証でHIDフレームなら ProtocolError。 */
  assertHidAllowed(frame: Frame): void {
    const isHid = frame.type === MessageType.KBD || frame.type === MessageType.MOUSE_REL;
    if (isHid && !this.authenticated) {
      throw new ProtocolError("認証前のHIDフレームは受け付けられません");
    }
  }
}

/** HELLOフレーム（トークン文字列のUTF-8バイト列をpayloadに持つ）。 */
export function encodeHello(token: string): Uint8Array {
  return encodeFrame(MessageType.HELLO, new TextEncoder().encode(token));
}

/** HELLO_OKフレーム（payloadは空）。 */
export function encodeHelloOk(): Uint8Array {
  return encodeFrame(MessageType.HELLO_OK, new Uint8Array(0));
}

/** HELLOフレームからトークンを取り出す。 */
export function decodeHello(frame: Frame): string {
  return new TextDecoder().decode(frame.payload);
}

/** PINGフレーム（payloadは空）。 */
export function encodePing(): Uint8Array {
  return encodeFrame(MessageType.PING, new Uint8Array(0));
}

/** PONGフレーム（payloadは空）。 */
export function encodePong(): Uint8Array {
  return encodeFrame(MessageType.PONG, new Uint8Array(0));
}

/** RELEASE_ALLフレーム（payloadは空）。 */
export function encodeReleaseAll(): Uint8Array {
  return encodeFrame(MessageType.RELEASE_ALL, new Uint8Array(0));
}

/** ERRORフレーム（メッセージのUTF-8バイト列をpayloadに持つ）。 */
export function encodeError(message: string): Uint8Array {
  return encodeFrame(MessageType.ERROR, new TextEncoder().encode(message));
}

/** キーボードHIDレポートのpayload（8バイト）をエンコードする。 */
export function encodeKbdPayload(report: KbdReport): Uint8Array {
  if (report.modifier < 0 || report.modifier > 0xff || !Number.isInteger(report.modifier)) {
    throw new ProtocolError("modifierが0..255の整数ではありません");
  }
  if (report.usages.length > 6) {
    throw new ProtocolError(`usageが6個を超えています: ${report.usages.length}個`);
  }
  const payload = new Uint8Array(KBD_REPORT_LENGTH);
  payload[0] = report.modifier;
  payload[1] = 0x00; // reserved
  report.usages.forEach((usage, i) => {
    if (usage < 0 || usage > 0xff || !Number.isInteger(usage)) {
      throw new ProtocolError("usageが0..255の整数ではありません");
    }
    payload[2 + i] = usage;
  });
  return payload;
}

/** キーボードHIDレポートのpayloadをデコードする。長さが8でなければ ProtocolError。 */
export function decodeKbdPayload(payload: Uint8Array): KbdReport {
  if (payload.length !== KBD_REPORT_LENGTH) {
    throw new ProtocolError(`キーボードレポートが${KBD_REPORT_LENGTH}バイトではありません`);
  }
  const usages: number[] = [];
  for (let i = 2; i < payload.length; i++) {
    if (payload[i] !== 0) usages.push(payload[i]);
  }
  return { modifier: payload[0], usages };
}

/** KBDフレームをエンコードする。 */
export function encodeKbd(report: KbdReport): Uint8Array {
  return encodeFrame(MessageType.KBD, encodeKbdPayload(report));
}

/** KBDフレームからキーボードHIDレポートを取り出す。 */
export function decodeKbd(frame: Frame): KbdReport {
  return decodeKbdPayload(frame.payload);
}

/** 相対座標マウスHIDレポートのpayload（6バイト）をエンコードする。 */
export function encodeMousePayload(report: MouseReport): Uint8Array {
  const checkDelta = (value: number, name: string): void => {
    if (value < -32767 || value > 32767 || !Number.isInteger(value)) {
      throw new ProtocolError(`${name}がint16の範囲外です: ${value}`);
    }
  };
  checkDelta(report.dx, "dx");
  checkDelta(report.dy, "dy");
  if (report.buttons < 0 || report.buttons > 0xff || !Number.isInteger(report.buttons)) {
    throw new ProtocolError("buttonsが0..255の整数ではありません");
  }
  if (report.wheel < -128 || report.wheel > 127 || !Number.isInteger(report.wheel)) {
    throw new ProtocolError(`wheelがint8の範囲外です: ${report.wheel}`);
  }
  const payload = new Uint8Array(MOUSE_REPORT_LENGTH);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  payload[0] = report.buttons;
  view.setInt16(1, report.dx, true); // LE
  view.setInt16(3, report.dy, true); // LE
  new Int8Array(payload.buffer, payload.byteOffset + 5, 1)[0] = report.wheel;
  return payload;
}

/** 相対座標マウスHIDレポートのpayloadをデコードする。長さが6でなければ ProtocolError。 */
export function decodeMousePayload(payload: Uint8Array): MouseReport {
  if (payload.length !== MOUSE_REPORT_LENGTH) {
    throw new ProtocolError(`マウスレポートが${MOUSE_REPORT_LENGTH}バイトではありません`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    buttons: payload[0],
    dx: view.getInt16(1, true), // LE
    dy: view.getInt16(3, true), // LE
    wheel: new Int8Array(payload.buffer, payload.byteOffset + 5, 1)[0],
  };
}

/** MOUSE_RELフレームをエンコードする。 */
export function encodeMouseRel(report: MouseReport): Uint8Array {
  return encodeFrame(MessageType.MOUSE_REL, encodeMousePayload(report));
}

/** MOUSE_RELフレームからマウスHIDレポートを取り出す。 */
export function decodeMouseRel(frame: Frame): MouseReport {
  return decodeMousePayload(frame.payload);
}

/** デバッグ用にバイト列をhex文字列へ変換する。 */
export function bytesToHex(bytes: Uint8Array): string {
  return toHex(bytes);
}