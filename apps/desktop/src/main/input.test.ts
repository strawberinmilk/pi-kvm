/**
 * 入力ロジックの単体テスト（issue #7、相対座標化は issue #36）。
 * キー変換表・相対移動の蓄積／間引き・wheel合算を検証する。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFrame, decodeKbdPayload, decodeMousePayload, MouseButton } from "@pi-kvm/protocol";
import {
  KEYCODE_TO_USAGE,
  keyCodeToUsage,
  isModifierCode,
  MODIFIER_BITS,
  KeyboardTracker,
  MouseThrottler,
  clampInt8,
  clampInt16,
  makeMouseFrame,
} from "./input.js";

/* ------------------------------------------------------------------ */
/* テスト用の疑似時計                                                   */
/* ------------------------------------------------------------------ */

class FakeClock {
  private t = 1000;
  private seq = 0;
  private timers: Array<{ id: number; callback: () => void; fireAt: number }> = [];
  scheduled: number[] = [];

  now(): number {
    return this.t;
  }
  schedule(callback: () => void, delayMs: number): number {
    const id = ++this.seq;
    this.scheduled.push(delayMs);
    this.timers.push({ id, callback, fireAt: this.t + delayMs });
    return id;
  }
  unschedule(id: number): void {
    this.timers = this.timers.filter((timer) => timer.id !== id);
  }
  /** 現在時刻を進め、期限到来のタイマを実行する。 */
  advance(ms: number): void {
    this.t += ms;
    const due = this.timers.filter((timer) => timer.fireAt <= this.t);
    this.timers = this.timers.filter((timer) => timer.fireAt > this.t);
    for (const timer of due) {
      timer.callback();
    }
  }
  pendingCount(): number {
    return this.timers.length;
  }
}

/* ------------------------------------------------------------------ */
/* キー変換表                                                           */
/* ------------------------------------------------------------------ */

describe("キー変換表（KeyboardEvent.code → HID usage）", () => {
  it("英字は a=0x04 から連番になる", () => {
    assert.equal(keyCodeToUsage("KeyA"), 0x04);
    assert.equal(keyCodeToUsage("KeyZ"), 0x1d);
    assert.equal(KEYCODE_TO_USAGE["KeyM"], 0x10);
  });

  it("数字は 1=0x1e..9=0x26, 0=0x27", () => {
    assert.equal(keyCodeToUsage("Digit1"), 0x1e);
    assert.equal(keyCodeToUsage("Digit9"), 0x26);
    assert.equal(keyCodeToUsage("Digit0"), 0x27);
  });

  it("JIS固有キーのusageが正しい（IntlRo=0x87, KanaMode=0x88, IntlYen=0x89, Convert=0x8a, NonConvert=0x8b）", () => {
    assert.equal(keyCodeToUsage("IntlRo"), 0x87); // ロー字
    assert.equal(keyCodeToUsage("KanaMode"), 0x88); // ろーマ字／かな
    assert.equal(keyCodeToUsage("IntlYen"), 0x89); // ¥
    assert.equal(keyCodeToUsage("HenkanMode"), 0x8a); // 変換
    assert.equal(keyCodeToUsage("Muhenkan"), 0x8b); // 無変換
    assert.equal(keyCodeToUsage("Backquote"), 0x35); // はうとこーと
    assert.equal(keyCodeToUsage("IntlBackslash"), 0x64);
  });

  it("修飾キーはusageを返さず、modifierビットで表現される", () => {
    assert.equal(keyCodeToUsage("ControlLeft"), undefined);
    assert.equal(keyCodeToUsage("ShiftRight"), undefined);
    assert.equal(isModifierCode("AltLeft"), true);
    assert.equal(isModifierCode("MetaRight"), true);
    assert.equal(isModifierCode("KeyA"), false);
    assert.equal(MODIFIER_BITS["ControlLeft"], 0x01);
    assert.equal(MODIFIER_BITS["MetaRight"], 0x80);
  });

  it("未知のコードやプロトタイプ汚染のキーはundefined", () => {
    assert.equal(keyCodeToUsage("Frobnicate"), undefined);
    assert.equal(keyCodeToUsage("toString"), undefined);
    assert.equal(keyCodeToUsage("__proto__"), undefined);
    assert.equal(keyCodeToUsage(""), undefined);
  });

  it("Fキー・矢印キー・Enter・Space・Deleteなど主要なusageを持つ", () => {
    assert.equal(keyCodeToUsage("F5"), 0x3e);
    assert.equal(keyCodeToUsage("ArrowUp"), 0x52);
    assert.equal(keyCodeToUsage("Enter"), 0x28);
    assert.equal(keyCodeToUsage("Space"), 0x2c);
    assert.equal(keyCodeToUsage("Delete"), 0x4c);
    assert.equal(keyCodeToUsage("Escape"), 0x29);
  });
});

/* ------------------------------------------------------------------ */
/* KeyboardTracker                                                      */
/* ------------------------------------------------------------------ */

describe("KeyboardTracker: 押下状態の保持と完全状態report", () => {
  it("押下するたびに完全状態のkeyboard reportが送出される", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.press("KeyA");
    assert.equal(emitted.length, 1);
    const report = decodeKbdPayload(decodeFrame(emitted[0]).payload);
    assert.deepEqual(report, { modifier: 0, usages: [0x04] });
  });

  it("修飾キーはmodifierビット、非修飾はusageになる", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.press("ShiftLeft");
    tracker.press("KeyA");
    const last = decodeKbdPayload(decodeFrame(emitted[emitted.length - 1]).payload);
    assert.deepEqual(last, { modifier: 0x02, usages: [0x04] });

    tracker.press("ControlLeft");
    const ctrlShift = decodeKbdPayload(decodeFrame(emitted[emitted.length - 1]).payload);
    assert.deepEqual(ctrlShift, { modifier: 0x03, usages: [0x04] });
  });

  it("同じキーの重複押下ではreportを送出しない", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.press("KeyA");
    tracker.press("KeyA");
    assert.equal(emitted.length, 1);
  });

  it("離下すると押下中キーから除外されたreportが送出される", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.press("KeyA");
    tracker.press("KeyB");
    tracker.release("KeyA");
    const last = decodeKbdPayload(decodeFrame(emitted[emitted.length - 1]).payload);
    assert.deepEqual(last, { modifier: 0, usages: [0x05] }); // KeyBだけ残る
  });

  it("離していないキーのreleaseは無視される", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.release("KeyA");
    assert.equal(emitted.length, 0);
  });

  it("releaseAllで全キーが離り、ゼロreportが送出される", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.press("ShiftLeft");
    tracker.press("KeyA");
    tracker.releaseAll();
    assert.equal(tracker.pressedCount, 0);
    const last = decodeKbdPayload(decodeFrame(emitted[emitted.length - 1]).payload);
    assert.deepEqual(last, { modifier: 0, usages: [] });
  });

  it("何も押していないときのreleaseAllではreportを送出しない", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.releaseAll();
    assert.equal(emitted.length, 0);
  });

  it("未知のコードは押下集合に入ってもreportに影響しない", () => {
    const emitted: Uint8Array[] = [];
    const tracker = new KeyboardTracker((frame) => emitted.push(frame));

    tracker.press("IntlKeyA"); // 表にないコード
    assert.equal(emitted.length, 1); // 変化として送出はされる
    const report = decodeKbdPayload(decodeFrame(emitted[0]).payload);
    assert.deepEqual(report, { modifier: 0, usages: [] });
  });
});

/* ------------------------------------------------------------------ */
/* MouseThrottler: 間引きとwheel合算                                    */
/* ------------------------------------------------------------------ */

describe("MouseThrottler: 相対移動の間引き（約125Hz・蓄積合算）", () => {
  it("初回の移動は即時に送出される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 200);
    assert.equal(emitted.length, 1);
    assert.deepEqual(emitted[0], { buttons: 0, dx: 100, dy: 200, wheel: 0 });
    // 送出間隔を保証するため後続送出用タイマが立っている
    assert.equal(clock.pendingCount(), 1);
  });

  it("8ms以内の複数回の移動は1つに間引かれ、移動量が蓄積される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(10, 20); // 即時送出
    throttler.move(5, 5);
    assert.equal(emitted.length, 1); // まだ未送出
    assert.ok(clock.pendingCount() >= 1);

    clock.advance(8);
    assert.equal(emitted.length, 2);
    assert.deepEqual(emitted[1], { buttons: 0, dx: 5, dy: 5, wheel: 0 }); // 蓄積分が1レポートになる
  });

  it("送出間隔は約8ms（125Hz）以上を維持する", () => {
    const clock = new FakeClock();
    const times: number[] = [];
    const throttler = new MouseThrottler(
      () => times.push(clock.now()),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 1ms刻みで移動し続ける
    for (let i = 0; i < 20; i++) {
      throttler.move(i * 10, i * 10);
      clock.advance(1);
    }
    assert.ok(times.length > 1);
    for (let i = 1; i < times.length; i++) {
      assert.ok(times[i] - times[i - 1] >= 7, "送出間隔が8ms未満になっている");
    }
  });

  it("flushNowで保留中の移動を即時送出し、タイマも解除される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 100);
    throttler.move(30, 40);
    throttler.flushNow();
    assert.equal(emitted.length, 2);
    assert.deepEqual(emitted[1], { buttons: 0, dx: 30, dy: 40, wheel: 0 });
    assert.equal(clock.pendingCount(), 0);
  });

  it("setButtonsでセットしたボタンが次送出のreportに反映される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.setButtons(MouseButton.LEFT | MouseButton.BACK);
    throttler.move(10, 10);
    assert.equal(emitted[0].buttons, MouseButton.LEFT | MouseButton.BACK);
  });

  it("大きな移動（pointer lock直後のspike）は±32767へ切り上げて送出され、余りは次サイクルへ持ち越さない", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 8ms超の間隔で1回だけ巨大な移動が届いた想定（spike後に入力が止まる）
    clock.advance(100);
    throttler.move(200000, -50000);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].dx, 32767);
    assert.equal(emitted[0].dy, -32767);
    // 静止後は空reportを送出しない（余りのみでflushしても発火しない）
    clock.advance(100);
    assert.equal(emitted.length, 1, "静止時に余りだけで空reportが送出されている");
  });

  it("蓄積が±32767を大きく超えても複数サイクルで上限まで送出される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 8ms間隔を跨いで各サイクルで40000pxずつ移動（pointer lock直後のspikeを想定）。
    // 1サイクルごとの蓄積は上限32767に頭打ちされ、余りは破棄される（issue #40）。
    // 即時送出のあとタイマが立っているため、2回目以降の move は蓄積のみで送出しない。
    // 送出はタイマ発火（flushNow）まで待ってから3回目として数える。
    throttler.move(40000, 0); // 即時送出: 32767（clamped）
    clock.advance(8); // 次サイクルのタイマを発火させ、蓄積分をflush
    throttler.move(40000, 0); // 蓄積: 40000（まだ送出しない）
    throttler.move(40000, 0); // 蓄積: 80000（まだ送出しない）
    clock.advance(8); // タイマ発火で flush: 32767（上限）
    const dxs = emitted.map((e) => e.dx);
    assert.equal(emitted.length, 2);
    assert.ok(dxs.every((d) => d === 32767), `各reportが上限32767に丸められない: ${dxs.join(",")}`);
    assert.ok(dxs.every((d) => d > 0), "移動方向（正）が保たれている");
  });

  it("NaN/Infinityの移動は無視され、送出・ストリーム停止が起きない", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(NaN, NaN);
    throttler.move(Infinity, -Infinity);
    clock.advance(100);
    assert.equal(emitted.length, 0, "非数値移動で空reportが送出されている");
  });

  it("静止時（移動0・wheel0）は空reportを送出しない", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 移動0の報告は多次あっても何もしない（pointer lock中のからかい対策）
    throttler.move(0, 0);
    throttler.wheel(0);
    throttler.flushNow();
    clock.advance(1000);
    assert.equal(emitted.length, 0, "静止時に空reportが送出されている");
  });
});

describe("MouseThrottler: wheelの合算とint8丸め", () => {
  it("timer待ちの間のwheelは合算され、次送出時に届く", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 100); // 即時送出（wheel=0）＋後続送出用タイマが立つ
    throttler.wheel(30);
    throttler.wheel(40);
    assert.equal(emitted.length, 1); // timer待ちのためwheelはまだ送出されない
    assert.equal(emitted[0].wheel, 0);

    clock.advance(8);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].wheel, 70); // 合算されたwheelが次送出に届く
  });

  it("移動のみの送出ではwheelが混入しない", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 1ms刻みで非ゼロ移動を続けてtimerを常に待機状態にしておく。
    // （0移動のreportは静止時送出抑止で捨てるため、初回i=0は0で送出されない）
    for (let i = 1; i <= 8; i++) {
      throttler.move(i, i);
      clock.advance(1);
    }
    assert.ok(emitted.length >= 1);
    assert.equal(emitted.every((e) => e.wheel === 0), true);
  });

  it("timer待ちの間にwheelを積むと次flushで合算値が届く", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 100); // 即時送出
    // timer待ちの間にwheelを積むには移動でtimerを立てる
    clock.advance(1); // まだ送出されない
    // この時点ではtimer待ち（1ms後にflush予定）
    throttler.wheel(30);
    throttler.wheel(40);
    clock.advance(8); // timer発火 → 合算wheel(70)が届く
    const wheels = emitted.map((e) => e.wheel);
    assert.ok(wheels.includes(70), `合算wheel 70 が届いていない: ${wheels.join(",")}`);
  });

  it("wheelはint8(-128..127)へ丸められて送出される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 即時送出経路で合算値がint8に丸まることを確認（timerなし）
    // wheel単独送出時は即時flushだが、合算確認のため一度moveでtimerを立てる
    throttler.move(0, 0);
    clock.advance(0.5); // 0.5ms進める（timer待ち状態に）
    throttler.wheel(200); // int8上限を大きく超える
    clock.advance(10);
    const wheels = emitted.map((e) => e.wheel);
    assert.ok(wheels.includes(127), `上限127に丸められない: ${wheels.join(",")}`);
  });

  it("負方向も-128で頭打ちになる", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(0, 0);
    clock.advance(0.5);
    throttler.wheel(-300);
    clock.advance(10);
    const wheels = emitted.map((e) => e.wheel);
    assert.ok(wheels.includes(-128), `下限-128に丸められない: ${wheels.join(",")}`);
  });

  it("wheelの境界値(-128/127/128/-129)と非数値を扱う（issue #40）", () => {
    assert.equal(clampInt8(127), 127);
    assert.equal(clampInt8(-128), -128);
    assert.equal(clampInt8(128), 127);
    assert.equal(clampInt8(-129), -128);
    assert.equal(clampInt8(Infinity), 0);
    assert.equal(clampInt8(-Infinity), 0);
    assert.equal(clampInt8(NaN), 0);
  });

  it("wheelは整数に切り捨てられる", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; dx: number; dy: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, dx, dy, wheel) => emitted.push({ buttons, dx, dy, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(0, 0);
    clock.advance(0.5);
    throttler.wheel(2.7);
    clock.advance(10);
    const wheels = emitted.map((e) => e.wheel);
    assert.ok(wheels.includes(2), `整数切り捨て（2）になっていない: ${wheels.join(",")}`);
  });
});

describe("clampInt8", () => {
  it("範囲内はそのまま（整数化）", () => {
    assert.equal(clampInt8(0), 0);
    assert.equal(clampInt8(50), 50);
    assert.equal(clampInt8(-50), -50);
  });

  it("上限127・下限-128に丸める", () => {
    assert.equal(clampInt8(1000), 127);
    assert.equal(clampInt8(-1000), -128);
    assert.equal(clampInt8(127.9), 127);
  });
});

/* ------------------------------------------------------------------ */
/* makeMouseFrame: フレームの往復                                       */
/* ------------------------------------------------------------------ */

describe("clampInt16", () => {
  it("範囲内の移動量はそのまま通る", () => {
    assert.equal(clampInt16(0), 0);
    assert.equal(clampInt16(12345), 12345);
    assert.equal(clampInt16(-12345), -12345);
  });

  it("i16の範囲外は-32767..32767にクランプされる（プロトコル制約・issue #40）", () => {
    assert.equal(clampInt16(40000), 32767);
    assert.equal(clampInt16(-40000), -32767); // -32768はencodeMouseRelが拒否するため使わない
  });

  it("境界値±32767・-32768・±32768は正しく丸められる", () => {
    assert.equal(clampInt16(32767), 32767);
    assert.equal(clampInt16(-32767), -32767);
    assert.equal(clampInt16(32768), 32767);
    assert.equal(clampInt16(-32768), -32767);
    assert.equal(clampInt16(Infinity), 0); // 非数値は0（ストリーム停止を防ぐ・issue #40）
    assert.equal(clampInt16(-Infinity), 0);
    assert.equal(clampInt16(NaN), 0);
  });

  it("小数は切り捨て（trunc）される", () => {
    assert.equal(clampInt16(3.7), 3);
    assert.equal(clampInt16(-3.7), -3);
  });
});

describe("makeMouseFrame: mouse reportフレームのエンコード", () => {
  it("ボタン・移動量・wheelが往復して保持一致する", () => {
    const frame = makeMouseFrame(MouseButton.LEFT | MouseButton.RIGHT, 12345, 6789, -3);
    const report = decodeMousePayload(decodeFrame(frame).payload);
    assert.deepEqual(report, {
      buttons: MouseButton.LEFT | MouseButton.RIGHT,
      dx: 12345,
      dy: 6789,
      wheel: -3,
    });
  });

  it("ボタン0・移動量0・wheel0も表現できる", () => {
    const frame = makeMouseFrame(0, 0, 0, 0);
    const report = decodeMousePayload(decodeFrame(frame).payload);
    assert.deepEqual(report, { buttons: 0, dx: 0, dy: 0, wheel: 0 });
  });

  it("巨大な移動量は±32767へクランプされ、符号を保ったまま往復する（issue #40）", () => {
    const frame = makeMouseFrame(0, 1000000, -1000000, 0);
    const report = decodeMousePayload(decodeFrame(frame).payload);
    assert.equal(report.dx, 32767);
    assert.equal(report.dy, -32767);
  });

  it("wheelの境界値127/-128はそのままエンコードされる", () => {
    const frame = makeMouseFrame(0, 0, 0, 127);
    assert.equal(decodeMousePayload(decodeFrame(frame).payload).wheel, 127);
    const frame2 = makeMouseFrame(0, 0, 0, -128);
    assert.equal(decodeMousePayload(decodeFrame(frame2).payload).wheel, -128);
  });

  it("NaN/Infinityは0としてエンコードされProtocolErrorにならない", () => {
    const frame = makeMouseFrame(0, NaN, Infinity, NaN);
    const report = decodeMousePayload(decodeFrame(frame).payload);
    assert.deepEqual(report, { buttons: 0, dx: 0, dy: 0, wheel: 0 });
  });
});
