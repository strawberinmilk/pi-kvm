/**
 * rendererから参照する型定義（preload.tsが公開するAPIの形）。
 * main側と同じ型をここに移してよい形にする（rendererはNode APIに触れない）。
 */

export type ConnectionState = "disconnected" | "connecting" | "connected" | "waiting-retry";

export interface ConnectionStatus {
  state: ConnectionState;
  target: string;
  udcState: string | null;
  lastError: string | null;
  retryInMs: number;
  failures: number;
}

export interface DiscoveredHost {
  name: string;
  address: string;
  port: number;
}

export interface SettingsSummary {
  host: string;
  port: number;
  hasToken: boolean;
}

export interface PiKvmApi {
  getSettings(): Promise<SettingsSummary>;
  saveSettings(host: string, port: number, token: string | null): Promise<{ hasToken: boolean }>;
  clearToken(): Promise<{ hasToken: boolean }>;
  discoverHosts(): Promise<DiscoveredHost[]>;
  getStatus(): Promise<ConnectionStatus>;
  onStatus(listener: (status: ConnectionStatus) => void): () => void;
  // 入力掴みAPI（issue #7）
  inputGrab(grabbed: boolean): Promise<boolean>;
  inputKey(code: string, down: boolean): Promise<boolean>;
  // 相対座標（ポインターロック中の movementX/Y）を送る（issue #36）。
  inputMouseMove(message: { movementX: number; movementY: number }): Promise<boolean>;
  // 相対座標の fire-and-forget 版（issue #61）。
  // rAF合算後に使い、イベントごとのIPCラウンドトリップを防ぐ。
  inputMouseMoveSend(message: { movementX: number; movementY: number }): void;
  inputMouseButton(name: string, down: boolean): Promise<boolean>;
  inputMouseWheel(dy: number): Promise<boolean>;
  inputReleaseAll(): Promise<boolean>;
  onInputReleased(listener: (reason: string) => void): () => void;
  // 実機確認用ログ（issue #59）
  logWrite(scope: string, message: string): void;
  getLogPath(): Promise<string>;
}

declare global {
  interface Window {
    piKvm: PiKvmApi;
  }
}