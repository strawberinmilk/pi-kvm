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
}

declare global {
  interface Window {
    piKvm: PiKvmApi;
  }
}