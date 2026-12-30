// 入力（キーボード／マウス）の純粋ロジック。Electron・IPC・ネットワークに依存しない。
//
// - KeyboardTracker: KeyboardEvent.code → HID usage の変換表を持ち、押下状態を保持。
//   押下／離脱のたびに「フル状態 report」を生成して onChange へ渡す（状態差分の同期）。
// - MouseThrottler: 相対座標（移動量）を合算して約125Hzに間引送出し、
//   間引いている間に wheel も合算する。

import { encodeKbd, encodeMouseRel, MouseButton } from "@pi-kvm/protocol";

/**
 * KeyboardEvent.code（物理位置）→ HID usage ID の変換表。
 * JIS 配列の独自キー（半角／全角・IntlRo、変換・無変換など）も含める。
 *
 * 修飾キーは usage ではなく modifier bit として report に現すため
 * usage 番号は持たない（0x80 の左修飾列は usage 表に存在しない）。
 */
export const KEYCODE_TO_USAGE: Record<string, number> = {
  // 英字
  KeyA: 0x04,
  KeyB: 0x05,
  KeyC: 0x06,
  KeyD: 0x07,
  KeyE: 0x08,
  KeyF: 0x09,
  KeyG: 0x0a,
  KeyH: 0x0b,
  KeyI: 0x0c,
  KeyJ: 0x0d,
  KeyK: 0x0e,
  KeyL: 0x0f,
  KeyM: 0x10,
  KeyN: 0x11,
  KeyO: 0x12,
  KeyP: 0x13,
  KeyQ: 0x14,
  KeyR: 0x15,
  KeyS: 0x16,
  KeyT: 0x17,
  KeyU: 0x18,
  KeyV: 0x19,
  KeyW: 0x1a,
  KeyX: 0x1b,
  KeyY: 0x1c,
  KeyZ: 0x1d,
  // 数字（上段）
  Digit1: 0x1e,
  Digit2: 0x1f,
  Digit3: 0x20,
  Digit4: 0x21,
  Digit5: 0x22,
  Digit6: 0x23,
  Digit7: 0x24,
  Digit8: 0x25,
  Digit9: 0x26,
  Digit0: 0x27,
  // 記号・括弧（USB HID 標準 usage。KeyboardEvent.code は物理位置基準）
  Minus: 0x2d, // - （ひらがなキーの JIS では -/=_）
  Equal: 0x2e, // =
  BracketLeft: 0x2f, // [（JIS では @/はく）
  BracketRight: 0x30, // ]（JIS では ]）
  Backslash: 0x31, // \
  IntlBackslash: 0x64, //ろ（JIS の はく／半角）
  Semicolon: 0x33, // ;
  Quote: 0x34, // '
  Backquote: 0x35, // `（JIS の ひょうおん）
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  // 機能キー F1..F12
  F1: 0x3a,
  F2: 0x3b,
  F3: 0x3c,
  F4: 0x3d,
  F5: 0x3e,
  F6: 0x3f,
  F7: 0x40,
  F8: 0x41,
  F9: 0x42,
  F10: 0x43,
  F11: 0x44,
  F12: 0x45,
  // 制御キー
  Escape: 0x29,
  Enter: 0x28,
  Tab: 0x2b,
  Backspace: 0x2a,
  Space: 0x2c,
  CapsLock: 0x39,
  // 機能キー
  Insert: 0x63,
  Delete: 0x4c,
  Home: 0x4a,
  End: 0x4e,
  PageUp: 0x4b,
  PageDown: 0x4d,
  ArrowUp: 0x52,
  ArrowDown: 0x51,
  ArrowLeft: 0x50,
  ArrowRight: 0x4f,
  // JIS 独自キー
  KanaMode: 0x88, // ろーマ字／かな（一部ブラウザの code）
  IntlRo: 0x87, // 半角／全角
  IntlYen: 0x89, // ¥（はっく）
  Convert: 0x8a, // 変換（Firefox では HenkanMode）
  HenkanMode: 0x8a,
  NonConvert: 0x8b, // 無変換（Firefox では Muhenkan）
  Muhenkan: 0x8b,
  // 修飾キー（KeyboardEvent.code）は modifier bit 側で処理するため表に含めない。
  // 参考（HID usage）: ControlLeft 0xe0, ShiftLeft 0xe1, AltLeft 0xe2, MetaLeft 0xe3
  // 右側は 0xe4..0xe7。
};

/** 修飾キーの code → modifier bit。KeyboardTracker の modifier バイト組み立てに使う。 */
export const MODIFIER_BITS: Record<string, number> = {
  ControlLeft: 0x01,
  ShiftLeft: 0x02,
  AltLeft: 0x04,
  MetaLeft: 0x08,
  ControlRight: 0x10,
  ShiftRight: 0x20,
  AltRight: 0x40,
  MetaRight: 0x80,
};

/** KeyboardEvent.code が修飾キーなら true。 */
export function isModifierCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODIFIER_BITS, code);
}

/**
 * code → HID usage。未知の code は undefined。
 * 修飾キー・範囲外 usage（0x00 や 0x200 以上）は表にもとから存在しない。
 */
export function keyCodeToUsage(code: string): number | undefined {
  if (Object.prototype.hasOwnProperty.call(KEYCODE_TO_USAGE, code)) {
    const usage = KEYCODE_TO_USAGE[code];
    return usage >= 0 && usage <= 0x1ff ? usage : undefined;
  }
  return undefined;
}

/**
 * キーボードの押下状態を保持し、変化のたびに「フル状態 report」を作る。
 * HID は差分ではなく全状態 report を送るため、押下／離脱のたびに
 * 現在の modifier + usage 配列をエンコードして onChange へ渡す。
 */
export class KeyboardTracker {
  private pressed = new Set<string>();
  private onChange: (report: Uint8Array) => void;

  constructor(onChange: (report: Uint8Array) => void) {
    this.onChange = onChange;
  }

  /** キー押下。既に押下中なら report を送らない。 */
  press(code: string): void {
    if (this.pressed.has(code)) return;
    this.pressed.add(code);
    this.emit();
  }

  /** キー離脱。押下中でなければ report を送らない。 */
  release(code: string): void {
    if (!this.pressed.has(code)) return;
    this.pressed.delete(code);
    this.emit();
  }

  /** 全キーを離す（フォーカス喪失・掴み解除・切断時）。押下中有りなら全解除 report を送る。 */
  releaseAll(): void {
    if (this.pressed.size === 0) return;
    this.pressed.clear();
    this.onChange(encodeKbd({ modifier: 0, usages: [] }));
  }

  /** 現在押下中のキー数（テスト・デバッグ用）。 */
  get pressedCount(): number {
    return this.pressed.size;
  }

  private emit(): void {
    const modifier = this.modifierByte();
    const usages: number[] = [];
    for (const code of this.pressed) {
      if (isModifierCode(code)) continue;
      const usage = keyCodeToUsage(code);
      if (usage !== undefined) usages.push(usage);
    }
    this.onChange(encodeKbd({ modifier, usages }));
  }

  private modifierByte(): number {
    let m = 0;
    for (const code of this.pressed) {
      const bit = MODIFIER_BITS[code];
      if (bit !== undefined) m |= bit;
    }
    return m;
  }
}

/** 相対座標マウスの移動量の上限。プロトコルは ±32767（-32768 は非使用）を要求する。 */
export const MOUSE_MAX_MOVE = 32767;

/**
 * int16（相対座標の移動量）に丸める。HID の相対マウス軸は符号付き16ビット。
 * プロトコル制約により -32767..32767 にクランプする（-32768 は encodeMouseRel が拒否する）。
 * NaN/Infinity は 0 に丸める（pointer lock 直後などに届く不正値による
 * ProtocolError 送出＝ストリーム停止を防ぐため、issue #40）。
 */
export function clampInt16(v: number): number {
  const t = Math.trunc(v);
  if (!Number.isFinite(t)) return 0;
  return Math.min(Math.max(t, -MOUSE_MAX_MOVE), MOUSE_MAX_MOVE);
}

/**
 * int8 に丸める（wheel は符号付き 1 バイト）。
 * NaN/Infinity は 0 に丸める（issue #40）。
 */
export function clampInt8(v: number): number {
  const t = Math.trunc(v);
  if (!Number.isFinite(t)) return 0;
  return Math.min(Math.max(t, -128), 127);
}

/** 相対座標マウスの report フレームを作る。移動量・wheel は境界値へクランプする。 */
export function makeMouseFrame(buttons: number, dx: number, dy: number, wheel: number): Uint8Array {
  return encodeMouseRel({ buttons, dx: clampInt16(dx), dy: clampInt16(dy), wheel: clampInt8(wheel) });
}

/**
 * マウス入力の間引き。移動量は約125Hz（8ms間隔）で合算して送り、
 * 間引いている間に wheel も合算して次の report に載せる。
 * 相対座標（issue #36）のため移動量は上書きではなく蓄積する。
 *
 * 実装は setTimeout を注入可能にしてあり、テストでは FakeClock で駆動する。
 */
export class MouseThrottler {
  /** 間引き間隔（ms）。1000/125 = 8ms ≒ 125Hz。 */
  static readonly INTERVAL_MS = 8;

  private emit: (buttons: number, x: number, y: number, wheel: number) => void;
  private now: () => number;
  /** 疑似時計との互換のため、ハンドルは number として扱う。 */
  private schedule: (cb: () => void, ms: number) => number;
  private unschedule: (handle: number) => void;

  /** 既定タイマ実装の無効値（this.timer === null と区別する）。 */
  private static readonly DEFAULT_TIMER = 0;

  private buttons = 0;
  /** 直近の flush で送出したボタン状態。移動ゼロでもボタン変化は届ける。 */
  private lastEmittedButtons = 0;
  private pendingDx = 0;
  private pendingDy = 0;
  private pendingWheel = 0;
  private lastSentAt = -Infinity;
  private timer: number | null = null;
  private hasPendingMove = false;

  constructor(
    emit: (buttons: number, x: number, y: number, wheel: number) => void,
    options?: {
      now?: () => number;
      schedule?: (cb: () => void, ms: number) => number;
      unschedule?: (handle: number) => void;
    },
  ) {
    this.emit = emit;
    this.now = options?.now ?? (() => Date.now());
    this.schedule = options?.schedule ?? ((cb, ms) => setTimeout(cb, ms) as unknown as number);
    this.unschedule = options?.unschedule ?? ((handle) => clearTimeout(handle as unknown as NodeJS.Timeout));
  }

  /**
   * マウス移動（移動量）。最初の報告は即時、以降は INTERVAL_MS 間隔で合算値を送る。
   * 待機中に呼ばれた移動量は蓄積され、次回の flush で合計値が送出される。
   * NaN/Infinity は 0 として扱う（issue #40）。
   */
  move(dx: number, dy: number): void {
    if (!Number.isFinite(dx)) dx = 0;
    if (!Number.isFinite(dy)) dy = 0;
    this.pendingDx += dx;
    this.pendingDy += dy;
    this.hasPendingMove = true;
    // 十分時間が経っていれば即時送出（初回・間隔超過時）。
    if (this.timer === null && this.now() - this.lastSentAt >= MouseThrottler.INTERVAL_MS) {
      this.flushNow();
    }
    // 送出後・待機中は後続送出用タイマを立て、間隔（≒8ms）とwheel合算を保証する。
    // （即時送出の経路でもここを通って次の送出間隔を維持する）
    if (this.timer === null) {
      const elapsed = this.now() - this.lastSentAt;
      const wait = Math.max(0, MouseThrottler.INTERVAL_MS - elapsed);
      const handle = this.schedule(() => {
        this.timer = null;
        this.flushNow();
      }, wait);
      if (handle !== MouseThrottler.DEFAULT_TIMER) this.timer = handle;
    }
  }

  /** ボタンの状態変化（押下／離脱）を即座に report へ反映する。 */
  setButtons(buttons: number): void {
    this.buttons = buttons;
    // ボタン変化は遅らせると体感が悪いため、座標保持のまま即時送出。
    this.flushNow();
  }

  /** ホイール。間引いている間合算し、次の report に載せる。NaN/Infinity は 0。 */
  wheel(dy: number): void {
    if (!Number.isFinite(dy)) dy = 0;
    this.pendingWheel += dy;
    // 移動待機中没有なら wheel だけでも即時送出（スクロールの遅延防止）。
    if (this.timer === null && !this.hasPendingMove) {
      this.flushNow();
    }
  }

  /** 現在送信中（または直近に送る予定）のボタン状態。 */
  get currentButtons(): number {
    return this.buttons;
  }

  /** キュー中のタイマーを破棄して即送出（掴み解除・切断時など）。 */
  flushNow(): void {
    if (this.timer !== null) {
      this.unschedule(this.timer);
      this.timer = null;
    }
    this.hasPendingMove = false;
    this.flush(this.now());
  }

  private flush(t: number): void {
    this.lastSentAt = t;
    const wheel = clampInt8(this.pendingWheel);
    this.pendingWheel = 0;
    // 蓄積値は ±32767 へクランプして送出し、蓄積バッファは空にする（issue #40）。
    // pointer lock 直後の巨大 movement をそのまま流すと対象PC側で
    // キャラクター上限を超えて解釈され、カーソルが左上へ戻されることがあるため、
    // 上限で頭打ちにする（余りは破棄。次の移動で追いつかれるため体感差は小さい）。
    const dx = clampInt16(this.pendingDx);
    const dy = clampInt16(this.pendingDy);
    this.pendingDx = 0;
    this.pendingDy = 0;
    // 移動ゼロ・wheel ゼロ・ボタン無変化なら送出しない（静止時の
    // 空 report によるカーソル挙動を避ける、issue #40）。
    // ただしボタン状態の変化は移動ゼロでも必ず届ける。
    if (dx === 0 && dy === 0 && wheel === 0 && this.buttons === this.lastEmittedButtons) return;
    this.lastEmittedButtons = this.buttons;
    this.emit(this.buttons, dx, dy, wheel);
  }
}

/** マウスボタンの定数を再 export（renderer 側でも使う）。 */
export { MouseButton };