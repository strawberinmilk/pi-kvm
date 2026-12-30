import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";

import {
  PROTOCOL_VERSION,
  HEADER_LENGTH,
  MessageType,
  MouseButton,
  ProtocolError,
  Frame,
  StreamParser,
  AuthGuard,
  encodeFrame,
  decodeFrame,
  encodeHello,
  decodeHello,
  encodeHelloOk,
  encodePing,
  encodePong,
  encodeReleaseAll,
  encodeError,
  encodeKbd,
  decodeKbd,
  encodeMouseRel,
  decodeMouseRel,
  encodeKbdPayload,
  encodeMousePayload,
  bytesToHex,
} from "./index";

interface GoldenVector {
  name: string;
  type: number;
  payload_hex: string;
  frame_hex: string;
  token?: string;
  modifier?: number;
  usages?: number[];
  buttons?: number;
  dx?: number;
  dy?: number;
  wheel?: number;
  message?: string;
}

interface GoldenVectorFile {
  description: string;
  protocol_version: number;
  vectors: GoldenVector[];
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

function loadGoldenVectors(): GoldenVectorFile {
  // dist/index.test.jsから見た場合とsrc直実行のどちらでも探す。
  const candidates = [
    path.resolve(__dirname, "../testdata/golden_vectors.json"),
    path.resolve(__dirname, "../../testdata/golden_vectors.json"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return JSON.parse(fs.readFileSync(candidate, "utf8")) as GoldenVectorFile;
    }
  }
  throw new Error(`ゴールデンベクタが見つかりません: ${candidates.join(", ")}`);
}

const golden = loadGoldenVectors();

describe("ゴールデンベクタ（共通JSONフィクスチャ）", () => {
  it("protocol_versionが実装と一致する", () => {
    assert.equal(golden.protocol_version, PROTOCOL_VERSION);
  });

  it("frame_hexがそのままデコード結果になる（payload一致・型一致）", () => {
    for (const vector of golden.vectors) {
      const frame = decodeFrame(fromHex(vector.frame_hex));
      assert.equal(frame.type, vector.type);
      assert.equal(bytesToHex(frame.payload), vector.payload_hex, `${vector.name}: payload不一致`);
    }
  });

  it("各型のencodeがframe_hexと完全一致する", () => {
    const byName = new Map(golden.vectors.map((v) => [v.name, v]));

    const hello = byName.get("hello")!;
    assert.equal(bytesToHex(encodeFrame(MessageType.HELLO, new TextEncoder().encode(hello.token!))), hello.frame_hex);

    const helloOk = byName.get("hello_ok")!;
    assert.equal(bytesToHex(encodeHelloOk()), helloOk.frame_hex);

    const kbd = byName.get("kbd")!;
    assert.equal(
      bytesToHex(encodeKbd({ modifier: kbd.modifier!, usages: kbd.usages! })),
      kbd.frame_hex
    );

    const mouse = byName.get("mouse_rel")!;
    assert.equal(
      bytesToHex(encodeMouseRel({ buttons: mouse.buttons!, dx: mouse.dx!, dy: mouse.dy!, wheel: mouse.wheel! })),
      mouse.frame_hex
    );

    const ping = byName.get("ping")!;
    assert.equal(bytesToHex(encodePing()), ping.frame_hex);

    const pong = byName.get("pong")!;
    assert.equal(bytesToHex(encodePong()), pong.frame_hex);

    const releaseAll = byName.get("release_all")!;
    assert.equal(bytesToHex(encodeReleaseAll()), releaseAll.frame_hex);

    const status = byName.get("status")!;
    assert.equal(bytesToHex(encodeFrame(MessageType.STATUS, fromHex(status.payload_hex))), status.frame_hex);

    const error = byName.get("error")!;
    assert.equal(bytesToHex(encodeError(error.message!)), error.frame_hex);
  });

  it("HIDレポートのデコード結果がゴールデンベクタのフィールドと一致する", () => {
    const kbd = golden.vectors.find((v) => v.name === "kbd")!;
    const report = decodeKbd(decodeFrame(fromHex(kbd.frame_hex)));
    assert.equal(report.modifier, kbd.modifier);
    assert.deepEqual(report.usages, kbd.usages);

    const mouse = golden.vectors.find((v) => v.name === "mouse_rel")!;
    const report2 = decodeMouseRel(decodeFrame(fromHex(mouse.frame_hex)));
    assert.equal(report2.buttons, mouse.buttons);
    assert.equal(report2.dx, mouse.dx);
    assert.equal(report2.dy, mouse.dy);
    assert.equal(report2.wheel, mouse.wheel);
  });

  it("HELLOトークンの往復", () => {
    const hello = golden.vectors.find((v) => v.name === "hello")!;
    const token = decodeHello(decodeFrame(fromHex(hello.frame_hex)));
    assert.equal(token, hello.token);
  });
});

describe("不正フレーム", () => {
  it("payloadが1024バイト超過ならencodeが例外", () => {
    const tooLong = new Uint8Array(1025);
    assert.throws(() => encodeFrame(MessageType.STATUS, tooLong), ProtocolError);
  });

  it("ヘッダで宣言された長さが1024超過ならdecodeが例外", () => {
    // length=0x0500(1280) をヘッダに持つ不正フレーム
    const bad = new Uint8Array([PROTOCOL_VERSION, MessageType.STATUS, 0x05, 0x00]);
    assert.throws(() => decodeFrame(bad), ProtocolError);
  });

  it("未知のtypeならdecodeが例外", () => {
    const bad = new Uint8Array([PROTOCOL_VERSION, 0x63, 0x00, 0x00]);
    assert.throws(() => decodeFrame(bad), ProtocolError);
  });

  it("未知のtypeならStreamParserのfeedが例外", () => {
    const parser = new StreamParser();
    assert.throws(() => parser.feed(new Uint8Array([PROTOCOL_VERSION, 0x63, 0x00, 0x00])), ProtocolError);
  });

  it("サポート外バージョンならdecodeが例外", () => {
    const bad = new Uint8Array([PROTOCOL_VERSION + 1, MessageType.PING, 0x00, 0x00]);
    assert.throws(() => decodeFrame(bad), ProtocolError);
  });

  it("ヘッダに届いていないならdecodeが例外", () => {
    assert.throws(() => decodeFrame(new Uint8Array([1, 2])), ProtocolError);
  });

  it("途中で切れたフレームならdecodeが例外", () => {
    const kbdFrame = fromHex("010300080200040506000000");
    assert.throws(() => decodeFrame(kbdFrame.slice(0, 10)), ProtocolError);
  });

  it("HIDレポートの長さが不正ならデコードが例外", () => {
    assert.throws(() => decodeKbd({ type: MessageType.KBD, payload: new Uint8Array(7) }), ProtocolError);
    assert.throws(() => decodeMouseRel({ type: MessageType.MOUSE_REL, payload: new Uint8Array(5) }), ProtocolError);
  });

  it("マウス移動量が範囲外ならencodeが例外", () => {
    const base = { buttons: MouseButton.LEFT, dx: 10, dy: 10, wheel: 0 };
    assert.throws(() => encodeMousePayload({ ...base, dx: 32768 }), ProtocolError);
    assert.throws(() => encodeMousePayload({ ...base, dy: -32768 }), ProtocolError);
    assert.throws(() => encodeMousePayload({ ...base, wheel: 128 }), ProtocolError);
  });

  it("usageが6個超過ならKBDのencodeが例外", () => {
    assert.throws(() => encodeKbdPayload({ modifier: 0, usages: [1, 2, 3, 4, 5, 6, 7] }), ProtocolError);
  });
});

describe("StreamParser（途中切れ・分割配信）", () => {
  it("1バイトずつ.feedしても完成後に全フレームを取り出せる", () => {
    const helloFrame = fromHex("0101000b64756d6d792d746f6b656e");
    const kbdFrame = fromHex("010300080200040506000000");
    const concat = new Uint8Array(helloFrame.length + kbdFrame.length);
    concat.set(helloFrame);
    concat.set(kbdFrame, helloFrame.length);

    const parser = new StreamParser();
    const frames: Frame[] = [];
    for (const byte of concat) {
      const chunk = new Uint8Array(1);
      chunk[0] = byte;
      frames.push(...parser.feed(chunk));
    }
    assert.equal(frames.length, 2);
    assert.equal(frames[0].type, MessageType.HELLO);
    assert.equal(bytesToHex(frames[0].payload), "64756d6d792d746f6b656e");
    assert.equal(frames[1].type, MessageType.KBD);
  });

  it("途中で切れたフレームはfeedで何も返さず、続きが来たら返す", () => {
    const kbdFrame = fromHex("010300080200040506000000");
    const parser = new StreamParser();
    assert.deepEqual(parser.feed(kbdFrame.slice(0, 5)), []);
    const frames = parser.feed(kbdFrame.slice(5));
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, MessageType.KBD);
  });

  it("複数フレームをまとめて1回のfeedで受け取れる", () => {
    const ping = fromHex("01050000");
    const pong = fromHex("01060000");
    const concat = new Uint8Array(ping.length + pong.length);
    concat.set(ping);
    concat.set(pong, ping.length);
    const frames = new StreamParser().feed(concat);
    assert.equal(frames.length, 2);
    assert.equal(frames[0].type, MessageType.PING);
    assert.equal(frames[1].type, MessageType.PONG);
  });
});

describe("AuthGuard（認証前のHID拒否）", () => {
  it("未認証ならKBD・MOUSE_RELが拒否される", () => {
    const guard = new AuthGuard();
    const kbd = decodeFrame(fromHex("010300080200040506000000"));
    const mouse = decodeFrame(fromHex("0104000603e803d007ff"));
    assert.throws(() => guard.assertHidAllowed(kbd), ProtocolError);
    assert.throws(() => guard.assertHidAllowed(mouse), ProtocolError);
  });

  it("認証前でもHID以外のフレームは通る", () => {
    const guard = new AuthGuard();
    assert.doesNotThrow(() => guard.assertHidAllowed(decodeFrame(fromHex("01050000")))); // PING
  });

  it("HELLO_OK受後はHIDフレームが通る", () => {
    const guard = new AuthGuard();
    guard.markHelloOk();
    assert.equal(guard.isAuthenticated, true);
    const kbd = decodeFrame(fromHex("010300080200040506000000"));
    assert.doesNotThrow(() => guard.assertHidAllowed(kbd));
  });
});