/**
 * ConnectionManagerの単体テスト（issue #6）。
 * 接続状態遷移と指数バックオフによる自動再接続を検証する。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { encodeHelloOk, encodePing, encodeFrame, MessageType } from "@pi-kvm/protocol";
import { ConnectionManager, type ConnectionStatus, type TcpConnection } from "./connection.js";

/** テスト用のソケットスタブ。イベントは明示的に発火させる。 */
class StubSocket {
  readonly dataListeners: Array<(chunk: Uint8Array) => void> = [];
  readonly errorListeners: Array<(err: Error) => void> = [];
  readonly closeListeners: Array<() => void> = [];
  readonly written: Uint8Array[] = [];
  destroyed = false;
  connected = false;
  connectCalls = 0;

  connect(): void {
    this.connectCalls += 1;
    this.connected = true;
  }
  write(data: Uint8Array): void {
    this.written.push(data);
  }
  destroy(): void {
    this.destroyed = true;
  }
  on(event: "data" | "error" | "close", listener: (arg: any) => void): void {
    if (event === "data") {
      this.dataListeners.push(listener as (chunk: Uint8Array) => void);
    } else if (event === "error") {
      this.errorListeners.push(listener as (err: Error) => void);
    } else {
      this.closeListeners.push(listener as () => void);
    }
  }

  emitData(chunk: Uint8Array): void {
    for (const l of this.dataListeners) {
      l(chunk);
    }
  }
  emitError(err: Error): void {
    for (const l of this.errorListeners) {
      l(err);
    }
  }
  emitClose(): void {
    for (const l of this.closeListeners) {
      l();
    }
  }
}

/** 疑似タイマ。テストが時刻を進められるようにする。 */
class FakeScheduler {
  private seq = 0;
  private timers: Array<{ id: number; callback: () => void; delayMs: number; cleared: boolean }> = [];

  schedule(callback: () => void, delayMs: number): any {
    const id = ++this.seq;
    this.timers.push({ id, callback, delayMs, cleared: false });
    return { id };
  }
  clear(timer: any): void {
    const entry = this.timers.find((t) => t.id === timer.id);
    if (entry !== undefined) {
      entry.cleared = true;
    }
  }
  /** 未解除のタイマを遅延順に1つ実行する。実行対象がなければfalse。 */
  fireNext(): boolean {
    const pending = this.timers.filter((t) => !t.cleared).sort((a, b) => a.delayMs - b.delayMs);
    if (pending.length === 0) {
      return false;
    }
    const entry = pending[0];
    entry.cleared = true;
    entry.callback();
    return true;
  }
  /** 予約中の未解除タイマの遅延一覧（ミリ秒）。 */
  pendingDelays(): number[] {
    return this.timers.filter((t) => !t.cleared).map((t) => t.delayMs);
  }
  /** 未解除タイマの数。 */
  pendingCount(): number {
    return this.timers.filter((t) => !t.cleared).length;
  }
}

function makeManager(scheduler: FakeScheduler, sockets: StubSocket[], overrides = {}) {
  let index = 0;
  const manager = new ConnectionManager({
    host: "10.0.0.2",
    port: 8765,
    token: "secret-token",
    socketFactory: () => {
      const socket = sockets[index];
      index += 1;
      return socket;
    },
    schedule: (cb, ms) => scheduler.schedule(cb, ms),
    clear: (t) => scheduler.clear(t),
    baseDelayMs: 1000,
    maxDelayMs: 8000,
    heartbeatIntervalMs: 3000,
    ...overrides,
  });
  const history: ConnectionStatus[] = [];
  manager.onStateChange = (status) => history.push(status);
  return { manager, history };
}

describe("ConnectionManager: 状態遷移", () => {
  it("startするとconnectingになり、HELLOが送信される", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager } = makeManager(scheduler, [socket]);

    manager.start();
    assert.equal(manager.status().state, "connecting");
    assert.equal(socket.connectCalls, 1);
    // HELLOが書き込まれている（エンコード済みなので長さだけ確認）
    assert.ok(socket.written.length === 1);
  });

  it("HELLO_OKを受けるとconnectedになり、heartbeatが予約される", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager } = makeManager(scheduler, [socket]);

    manager.start();
    socket.emitData(encodeHelloOk());
    assert.equal(manager.status().state, "connected");
    assert.equal(manager.status().failures, 0);
    assert.equal(manager.status().lastError, null);
    // heartbeat用のタイマが予約されている
    assert.ok(scheduler.pendingDelays().includes(3000));
  });

  it("heartbeat間隔がくるとPINGが送信される", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager } = makeManager(scheduler, [socket]);

    manager.start();
    socket.emitData(encodeHelloOk());
    const before = socket.written.length;
    scheduler.fireNext(); // heartbeat発火
    assert.ok(socket.written.length > before);
    // 送信されたフレームがPINGである
    const latest = socket.written[socket.written.length - 1];
    assert.deepEqual(latest, encodePing());
  });

  it("STATUSフレームのpayloadがUDC状態になる", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager } = makeManager(scheduler, [socket]);

    manager.start();
    socket.emitData(encodeHelloOk());
    const payload = new TextEncoder().encode("usb-gadget ready");
    socket.emitData(encodeFrame(MessageType.STATUS, payload));
    assert.equal(manager.status().udcState, "usb-gadget ready");
  });

  it("stopするとdisconnectedになり、ソケット破棄・タイマ解除される", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager } = makeManager(scheduler, [socket]);

    manager.start();
    socket.emitData(encodeHelloOk());
    manager.stop();
    assert.equal(manager.status().state, "disconnected");
    assert.ok(socket.destroyed);
    assert.equal(scheduler.pendingCount(), 0);
  });
});

describe("ConnectionManager: 再接続と指数バックオフ", () => {
  it("ソケットエラーでwaiting-retryになり、初回はbaseDelayMsで再試行する", () => {
    const scheduler = new FakeScheduler();
    const socket1 = new StubSocket();
    const socket2 = new StubSocket();
    const { manager, history } = makeManager(scheduler, [socket1, socket2]);

    manager.start();
    socket1.emitError(new Error("ECONNREFUSED"));
    assert.equal(manager.status().state, "waiting-retry");
    assert.equal(manager.status().failures, 1);
    assert.equal(manager.status().lastError, "ECONNREFUSED");
    assert.equal(manager.status().retryInMs, 1000);
    assert.ok(socket1.destroyed);
    assert.deepEqual(scheduler.pendingDelays(), [1000]);

    // バックオフ後に再試行される
    scheduler.fireNext();
    assert.equal(manager.status().state, "connecting");
    assert.equal(socket2.connectCalls, 1);
  });

  it("失敗が続くと待機時間が指数的に伸びる（1000→2000→4000…）", () => {
    const scheduler = new FakeScheduler();
    const sockets = Array.from({ length: 6 }, () => new StubSocket());
    const { manager } = makeManager(scheduler, sockets);

    manager.start();
    // 1回目失敗 → 1000ms
    sockets[0].emitError(new Error("boom"));
    assert.equal(manager.status().retryInMs, 1000);
    scheduler.fireNext();
    // 2回目失敗 → 2000ms
    sockets[1].emitError(new Error("boom"));
    assert.equal(manager.status().failures, 2);
    assert.equal(manager.status().retryInMs, 2000);
    scheduler.fireNext();
    // 3回目失敗 → 4000ms
    sockets[2].emitError(new Error("boom"));
    assert.equal(manager.status().failures, 3);
    assert.equal(manager.status().retryInMs, 4000);
    scheduler.fireNext();
    // 4回目失敗 → 8000ms
    sockets[3].emitError(new Error("boom"));
    assert.equal(manager.status().failures, 4);
    assert.equal(manager.status().retryInMs, 8000);
    scheduler.fireNext();
    // 5回目失敗 → maxDelayMsで上限を切る
    sockets[4].emitError(new Error("boom"));
    assert.equal(manager.status().failures, 5);
    assert.equal(manager.status().retryInMs, 8000);
  });

  it("再接続に成功するとfailuresとlastErrorがリセットされる", () => {
    const scheduler = new FakeScheduler();
    const socket1 = new StubSocket();
    const socket2 = new StubSocket();
    const { manager } = makeManager(scheduler, [socket1, socket2]);

    manager.start();
    socket1.emitError(new Error("boom"));
    assert.equal(manager.status().failures, 1);
    scheduler.fireNext();
    socket2.emitData(encodeHelloOk());
    assert.equal(manager.status().state, "connected");
    assert.equal(manager.status().failures, 0);
    assert.equal(manager.status().lastError, null);
  });

  it("接続が切断されても自動再接続する", () => {
    const scheduler = new FakeScheduler();
    const socket1 = new StubSocket();
    const socket2 = new StubSocket();
    const { manager } = makeManager(scheduler, [socket1, socket2]);

    manager.start();
    socket1.emitData(encodeHelloOk());
    socket1.emitClose();
    assert.equal(manager.status().state, "waiting-retry");
    assert.equal(manager.status().lastError, "接続が切断されました");
    scheduler.fireNext();
    assert.equal(manager.status().state, "connecting");
    assert.equal(socket2.connectCalls, 1);
  });

  it("ERRORフレームを受けるとlastErrorにメッセージを記録して再接続する", () => {
    const scheduler = new FakeScheduler();
    const socket1 = new StubSocket();
    const socket2 = new StubSocket();
    const { manager } = makeManager(scheduler, [socket1, socket2]);

    manager.start();
    const payload = new TextEncoder().encode("token mismatch");
    socket1.emitData(encodeFrame(MessageType.ERROR, payload));
    assert.equal(manager.status().state, "waiting-retry");
    assert.equal(manager.status().lastError, "token mismatch");
    scheduler.fireNext();
    assert.equal(manager.status().state, "connecting");
  });

  it("停止中は再接続を試みない", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager } = makeManager(scheduler, [socket]);

    manager.start();
    manager.stop();
    // 予約済みタイマを全部解除して実行しても再接続しない
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(manager.status().state, "disconnected");
  });

  it("状態遷移の履歴がコールバックで通知される", () => {
    const scheduler = new FakeScheduler();
    const socket = new StubSocket();
    const { manager, history } = makeManager(scheduler, [socket]);

    manager.start();
    socket.emitData(encodeHelloOk());
    const states = history.map((s) => s.state);
    assert.ok(states.includes("connecting"));
    assert.ok(states.includes("connected"));
  });
});