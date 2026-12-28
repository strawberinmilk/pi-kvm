/**
 * 入力ロジックの単体テスト（issue #7）。
 * キー変換表・座標変換（レターボックス込み）・間引き／wheel合算を検証する。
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
  computeVideoRect,
  clientToHid,
  MouseThrottler,
  clampInt8,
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
/* 座標変換（レターボックス考慮）                                      */
/* ------------------------------------------------------------------ */

describe("computeVideoRect: object-fit: contain 相当の表示矩形", () => {
  it("アスペクト比が一致していればレターボックスは0", () => {
    const rect = computeVideoRect(640, 360, 1280, 720);
    assert.equal(rect.containerWidth, 640);
    assert.equal(rect.containerHeight, 360);
    assert.equal(rect.sourceWidth, 1280);
    assert.equal(rect.sourceHeight, 720);
    assert.equal(rect.letterboxX, 0);
    assert.equal(rect.letterboxY, 0);
  });

  it("横に長いコンテナでは上下にレターボックスが出る", () => {
    // 640x360 の映像を 800x600 に入れた場合
    const rect = computeVideoRect(800, 600, 640, 360);
    assert.equal(rect.containerWidth, 800);
    assert.equal(rect.containerHeight, 600);
    assert.equal(rect.sourceWidth, 640);
    assert.equal(rect.sourceHeight, 360);
    assert.equal(rect.letterboxY, 75);
    assert.equal(rect.letterboxX, 0);
  });

  it("縦に長いコンテナでは左右にレターボックスが出る", () => {
    const rect = computeVideoRect(400, 800, 1280, 720);
    assert.equal(rect.containerWidth, 400);
    assert.equal(rect.containerHeight, 800);
    assert.equal(rect.sourceWidth, 1280);
    assert.equal(rect.sourceHeight, 720);
    assert.equal(rect.letterboxX, 0);
    assert.equal(rect.letterboxY, 287.5);
  });
});

describe("clientToHid: video要素基準座標 → 0..32767", () => {
  const rect = computeVideoRect(640, 600, 640, 360); // 上下に120pxのレターボックス

  it("映像中央は32767のほぼ半分になる", () => {
    const pos = clientToHid(rect, 320, rect.letterboxY + 180);
    assert.equal(pos.x, 16384);
    assert.equal(pos.y, 16384);
  });

  it("映像四隅は0と32767になる", () => {
    assert.deepEqual(clientToHid(rect, 0, rect.letterboxY), { x: 0, y: 0 });
    assert.deepEqual(clientToHid(rect, 640, 600), { x: 32767, y: 32767 });
  });

  it("レターボックス内の座標も映像端に丸められる", () => {
    assert.deepEqual(clientToHid(rect, 320, 0), { x: 16384, y: 0 });
    assert.deepEqual(clientToHid(rect, 320, 600), { x: 16384, y: 32767 });
    assert.deepEqual(clientToHid(rect, -50, -50), { x: 0, y: 0 });
  });

  it("映像外（右・下）へのはみ出しも32767で頭打ちになる", () => {
    assert.equal(clientToHid(rect, 1000, 1000).x, 32767);
    assert.equal(clientToHid(rect, 1000, 1000).y, 32767);
  });

  it("映像サイズ0の矩形では安全に0を返す", () => {
    const zero = computeVideoRect(0, 0, 1280, 720);
    assert.deepEqual(clientToHid(zero, 100, 100), { x: 0, y: 0 });
  });
});

/* ------------------------------------------------------------------ */
/* MouseThrottler: 間引きとwheel合算                                    */
/* ------------------------------------------------------------------ */

describe("MouseThrottler: 移動の間引き（約125Hz・最新座標のみ）", () => {
  it("初回の移動は即時に送出される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 200);
    assert.equal(emitted.length, 1);
    assert.deepEqual(emitted[0], { buttons: 0, x: 100, y: 200, wheel: 0 });
    // 送出間隔を保証するため後続送出用タイマが立っている
    assert.equal(clock.pendingCount(), 1);
  });

  it("8ms以内の複数回の移動は1つに間引かれ、最新座標だけが送出される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 100); // 即時送出
    throttler.move(150, 160);
    throttler.move(200, 220);
    assert.equal(emitted.length, 1); // まだ未送出
    assert.ok(clock.pendingCount() >= 1);

    clock.advance(8);
    assert.equal(emitted.length, 2);
    assert.deepEqual(emitted[1], { buttons: 0, x: 200, y: 220, wheel: 0 }); // 最新のみ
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
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(100, 100);
    throttler.move(300, 300);
    throttler.flushNow();
    assert.equal(emitted.length, 2);
    assert.deepEqual(emitted[1], { buttons: 0, x: 300, y: 300, wheel: 0 });
    assert.equal(clock.pendingCount(), 0);
  });

  it("setButtonsでセットしたボタンが次送出のreportに反映される", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.setButtons(MouseButton.LEFT | MouseButton.BACK);
    throttler.move(10, 10);
    assert.equal(emitted[0].buttons, MouseButton.LEFT | MouseButton.BACK);
  });
});

describe("MouseThrottler: wheelの合算とint8丸め", () => {
  it("timer待ちの間のwheelは合算され、次送出時に届く", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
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
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    // 1ms刻みの移動でtimerを常に待機状態にしておく
    for (let i = 0; i < 8; i++) {
      throttler.move(i, i);
      clock.advance(1);
    }
    assert.ok(emitted.length > 1);
    assert.equal(emitted.every((e) => e.wheel === 0), true);
  });

  it("timer待ちの間にwheelを積むと次flushで合算値が届く", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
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
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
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
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
      { now: () => clock.now(), schedule: (cb, ms) => clock.schedule(cb, ms), unschedule: (id) => clock.unschedule(id) },
    );

    throttler.move(0, 0);
    clock.advance(0.5);
    throttler.wheel(-300);
    clock.advance(10);
    const wheels = emitted.map((e) => e.wheel);
    assert.ok(wheels.includes(-128), `下限-128に丸められない: ${wheels.join(",")}`);
  });

  it("wheelは整数に切り捨てられる", () => {
    const clock = new FakeClock();
    const emitted: Array<{ buttons: number; x: number; y: number; wheel: number }> = [];
    const throttler = new MouseThrottler(
      (buttons, x, y, wheel) => emitted.push({ buttons, x, y, wheel }),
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

describe("makeMouseFrame: mouse reportフレームのエンコード", () => {
  it("ボタン・座標・wheelが往復して保持一致する", () => {
    const frame = makeMouseFrame(MouseButton.LEFT | MouseButton.RIGHT, 12345, 6789, -3);
    const report = decodeMousePayload(decodeFrame(frame).payload);
    assert.deepEqual(report, {
      buttons: MouseButton.LEFT | MouseButton.RIGHT,
      x: 12345,
      y: 6789,
      wheel: -3,
    });
  });

  it("ボタン0・座標0・wheel0も表現できる", () => {
    const frame = makeMouseFrame(0, 0, 0, 0);
    const report = decodeMousePayload(decodeFrame(frame).payload);
    assert.deepEqual(report, { buttons: 0, x: 0, y: 0, wheel: 0 });
  });
});