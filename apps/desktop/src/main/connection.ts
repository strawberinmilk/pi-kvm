/**
 * メインプロセスでのPiデモンへのTCP接続管理（issue #6）。
 *
 * - 未接続 → 接続試行 → 接続済み、という状態遷移を持つ
 * - 失敗時は指数バックオフで自動再接続する
 * - 接続済みになってから一定間隔でPINGを送り、PONGで生存確認する
 * - STATUSフレーム（UDC状態）を通知する
 *
 * ソケットとタイマは注入可能にしてあり、単体テストできる。
 */

import * as net from "net";
import { MessageType, StreamParser, encodeHello, encodePing } from "@pi-kvm/protocol";

/** 接続状態。文字列リテラルで定義（const enumにするとesbuildのバンドルと相性が悪いため）。 */
export type ConnectionState = "disconnected" | "connecting" | "connected" | "waiting-retry";

/** 接続中の詳細情報（UDC状態などを含む）。 */
export interface ConnectionStatus {
  state: ConnectionState;
  /** 接続先 "host:port"。 */
  target: string;
  /** PiからのSTATUSフレーム（UDC状態のUTF-8文字列）。未取得ならnull。 */
  udcState: string | null;
  /** 最後に発生したエラーの説明。なければnull。 */
  lastError: string | null;
  /** 次再接続までの待機ミリ秒（WAITING_RETRY時）。 */
  retryInMs: number;
  /** 連続接続失敗回数（バックオフ計算に使う）。 */
  failures: number;
}

/** 接続中のソケットを抽象する接口（実装: net.Socket）。テストではスタブを注入する。 */
export interface TcpConnection {
  connect(): void;
  write(data: Uint8Array): void;
  destroy(): void;
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "close", listener: () => void): void;
}

/** 実net.SocketをTcpConnectionとして包む。 */
export function netSocketFactory(host: string, port: number): TcpConnection {
  const socket = new net.Socket();
  return {
    connect: () => socket.connect(port, host),
    write: (data) => socket.write(Buffer.from(data)),
    destroy: () => socket.destroy(),
    on: (event, listener) => socket.on(event, listener as (...args: unknown[]) => void),
  };
}

export type SocketFactory = (host: string, port: number) => TcpConnection;
export type Timer = ReturnType<typeof setTimeout>;
export type ScheduleFn = (callback: () => void, delayMs: number) => Timer;
export type ClearFn = (timer: Timer) => void;

const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5000;

export interface ConnectionManagerOptions {
  /** Piのホスト名またはIP。 */
  host: string;
  /** ポート番号。 */
  port: number;
  /** 認証トークン（HELLOのpayloadになる）。 */
  token: string;
  /** ソケット生成。既定は実net.Socket。テストではスタブを注入する。 */
  socketFactory?: SocketFactory;
  /** テスト用に時刻を進められるスケジューラ。既定はsetTimeout。 */
  schedule?: ScheduleFn;
  clear?: ClearFn;
  /** バックオフの初期待機時間（ミリ秒）。 */
  baseDelayMs?: number;
  /** バックオフの上限（ミリ秒）。 */
  maxDelayMs?: number;
  /** heartbeat（PING）送信間隔（ミリ秒）。 */
  heartbeatIntervalMs?: number;
}

/**
 * TCP接続を管理する。状態や詳細が変化するたびに onStateChange が呼ばれる。
 */
export class ConnectionManager {
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly socketFactory: SocketFactory;
  private readonly schedule: ScheduleFn;
  private readonly clear: ClearFn;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly heartbeatIntervalMs: number;

  private state: ConnectionState = "disconnected";
  private udcState: string | null = null;
  private lastError: string | null = null;
  private failures = 0;
  private conn: TcpConnection | null = null;
  private retryTimer: Timer | null = null;
  private heartbeatTimer: Timer | null = null;
  private stopped = false;

  /** 状態変化通知のコールバック。main.tsがUIへ転送する。 */
  onStateChange: ((status: ConnectionStatus) => void) | null = null;

  constructor(options: ConnectionManagerOptions) {
    this.host = options.host;
    this.port = options.port;
    this.token = options.token;
    this.socketFactory = options.socketFactory ?? netSocketFactory;
    this.schedule = options.schedule ?? ((cb, ms) => setTimeout(cb, ms));
    this.clear = options.clear ?? ((t) => clearTimeout(t));
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  /** 現在の状態のスナップショット。 */
  status(): ConnectionStatus {
    return {
      state: this.state,
      target: `${this.host}:${this.port}`,
      udcState: this.udcState,
      lastError: this.lastError,
      retryInMs: this.state === "waiting-retry" ? this.nextBackoffMs() : 0,
      failures: this.failures,
    };
  }

  /** 接続管理を開始する（初回接続試行）。 */
  start(): void {
    this.stopped = false;
    this.attemptConnect();
    this.notify();
  }

  /** 接続管理を停止する（ソケット切断・タイマ解除。再起動は不可）。 */
  stop(): void {
    this.stopped = true;
    this.cancelTimers();
    this.closeSocket();
    this.setState("disconnected");
    this.notify();
  }

  /** 次再接続までのバックオフ時間（ミリ秒）。指数的に伸びるがmaxDelayMsで上限を切る。 */
  nextBackoffMs(): number {
    if (this.failures === 0) {
      return this.baseDelayMs;
    }
    const delay = this.baseDelayMs * Math.pow(2, this.failures - 1);
    return Math.min(delay, this.maxDelayMs);
  }

  private attemptConnect(): void {
    if (this.stopped) {
      return;
    }
    const parser = new StreamParser();
    const conn = this.socketFactory(this.host, this.port);
    this.conn = conn;
    this.setState("connecting");

    conn.on("data", (chunk: Uint8Array) => {
      try {
        for (const frame of parser.feed(chunk)) {
          this.handleFrame(frame);
        }
      } catch (err) {
        // プロトコル違反: 接続を破棄して再接続へ
        this.lastError = err instanceof Error ? err.message : String(err);
        this.onConnectionFailed();
      }
    });

    conn.on("error", (err: Error) => {
      this.lastError = err.message;
      this.onConnectionFailed();
    });

    conn.on("close", () => {
      this.conn = null;
      if (this.stopped) {
        return;
      }
      this.lastError = this.lastError ?? "接続が切断されました";
      this.onConnectionFailed();
    });

    // net.Socketはconnect確定前でもwriteをバッファするため、
    // 接続試行とHELLO送信を続けて行う。
    conn.connect();
    try {
      conn.write(encodeHello(this.token));
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.onConnectionFailed();
    }
  }

  /**
   * HID系フレーム（KBD/MOUSE）をPiへ送信する。issue #7。
   * 接続済みのときだけ書き込み、それ以外はfalseを返す。
   * 書き込み失敗は lastError に記録し、falseを返す（再接続ロジックはtriggerしない）。
   */
  sendHid(data: Uint8Array): boolean {
    if (this.state !== "connected" || this.conn === null) {
      return false;
    }
    try {
      this.conn.write(data);
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private handleFrame(frame: { type: MessageType; payload: Uint8Array }): void {
    switch (frame.type) {
      case MessageType.HELLO_OK:
        this.failures = 0;
        this.lastError = null;
        this.setState("connected");
        this.startHeartbeat();
        break;
      case MessageType.STATUS:
        // payloadはUDC状態のUTF-8文字列
        this.udcState = new TextDecoder().decode(frame.payload);
        break;
      case MessageType.PONG:
        // heartbeatの応答。状態遷移は不要。
        break;
      case MessageType.ERROR:
        // Pi側が拒否した（トークン違いなど）。再接続を継続する。
        this.lastError = new TextDecoder().decode(frame.payload);
        this.onConnectionFailed();
        break;
      default:
        // HID系フレームは送信専用。受信は無視する。
        break;
    }
  }

  private startHeartbeat(): void {
    this.cancelHeartbeat();
    const timer = this.schedule(() => {
      if (this.stopped || this.conn === null || this.state !== "connected") {
        return;
      }
      try {
        this.conn!.write(encodePing());
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      // 次のbeatを予約する
      this.startHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer = timer;
  }

  private cancelHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      this.clear(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private cancelRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.clear(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private cancelTimers(): void {
    this.cancelRetryTimer();
    this.cancelHeartbeat();
  }

  private closeSocket(): void {
    if (this.conn !== null) {
      this.conn.destroy();
      this.conn = null;
    }
  }

  private onConnectionFailed(): void {
    this.cancelTimers();
    this.closeSocket();
    this.failures += 1;
    this.setState("waiting-retry");
    // バックオフ後に再接続を試みる
    const delay = this.nextBackoffMs();
    this.retryTimer = this.schedule(() => {
      this.retryTimer = null;
      this.attemptConnect();
    }, delay);
  }

  private setState(next: ConnectionState): void {
    this.state = next;
    this.notify();
  }

  private notify(): void {
    if (this.onStateChange !== null) {
      this.onStateChange(this.status());
    }
  }
}