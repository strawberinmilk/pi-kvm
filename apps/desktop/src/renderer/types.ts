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
  inputMouseMove(message: {
    containerWidth: number;
    containerHeight: number;
    sourceWidth: number;
    sourceHeight: number;
    clientX: number;
    clientY: number;
  }): Promise<boolean>;
  inputMouseButton(name: string, down: boolean): Promise<boolean>;
  inputMouseWheel(dy: number): Promise<boolean>;
  inputReleaseAll(): Promise<boolean>;
  onInputReleased(listener: (reason: string) => void): () => void;
}

declare global {
  interface Window {
    piKvm: PiKvmApi;
  }
}