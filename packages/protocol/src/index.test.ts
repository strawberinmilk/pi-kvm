import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { decodeEvent, encodeEvent, InputEvent } from "./index";

describe("プロトコルのエンコード/デコード", () => {
  it("moveイベントを往復できる", () => {
    const event: InputEvent = { type: "move", dx: 10, dy: -5 };
    assert.deepEqual(decodeEvent(encodeEvent(event)), event);
  });

  it("clickイベントを往復できる", () => {
    const event: InputEvent = { type: "click", button: "left" };
    assert.deepEqual(decodeEvent(encodeEvent(event)), event);
  });

  it("keyイベントを往復できる", () => {
    const event: InputEvent = { type: "key", key: "a", pressed: true };
    assert.deepEqual(decodeEvent(encodeEvent(event)), event);
  });

  it("未知のイベント種別は拒否する", () => {
    const raw = JSON.stringify({ v: 1, type: "unknown" });
    assert.throws(() => decodeEvent(raw));
  });

  it("不正なJSONは拒否する", () => {
    assert.throws(() => decodeEvent("not-json"));
  });
});
