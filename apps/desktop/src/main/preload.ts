/**
 * プリロードスクリプト（issue #6）。
 *
 * contextIsolationを有効にした状態で、rendererへ最小限のAPIのみ公開する。
 * Node API（fs・child_process・netなど）はrendererへ一切出さない。
 */

import { contextBridge, ipcRenderer } from "electron";
import type { ConnectionStatus } from "./connection";
import type { DiscoveredHost } from "./mdns";

interface SettingsSummary {
  host: string;
  port: number;
  hasToken: boolean;
}

const api = {
  getSettings(): Promise<SettingsSummary> {
    return ipcRenderer.invoke("settings-get") as Promise<SettingsSummary>;
  },
  saveSettings(host: string, port: number, token: string | null): Promise<{ hasToken: boolean }> {
    return ipcRenderer.invoke("settings-save", host, port, token) as Promise<{ hasToken: boolean }>;
  },
  clearToken(): Promise<{ hasToken: boolean }> {
    return ipcRenderer.invoke("settings-clear-token") as Promise<{ hasToken: boolean }>;
  },
  discoverHosts(): Promise<DiscoveredHost[]> {
    return ipcRenderer.invoke("mdns-discover") as Promise<DiscoveredHost[]>;
  },
  getStatus(): Promise<ConnectionStatus> {
    return ipcRenderer.invoke("connection-status-get") as Promise<ConnectionStatus>;
  },
  onStatus(listener: (status: ConnectionStatus) => void): () => void {
    const handler = (_event: unknown, status: ConnectionStatus) => listener(status);
    ipcRenderer.on("connection-status", handler);
    return () => {
      ipcRenderer.removeListener("connection-status", handler);
    };
  },
  // 入力掴みAPI（issue #7）
  inputGrab(grabbed: boolean): Promise<boolean> {
    return ipcRenderer.invoke("input:grab", grabbed) as Promise<boolean>;
  },
  inputKey(code: string, down: boolean): Promise<boolean> {
    return ipcRenderer.invoke("input:key", code, down) as Promise<boolean>;
  },
  // 相対座標（ポインターロック中の movementX/Y）を送る（issue #36）。
  inputMouseMove(message: { movementX: number; movementY: number }): Promise<boolean> {
    return ipcRenderer.invoke("input:mouse-move", message) as Promise<boolean>;
  },
  // 相対座標の fire-and-forget 版（issue #61）。
  // Promiseの返却を待たないため、マウス移動ごとのIPCラウンドトリップが堆積しない。
  inputMouseMoveSend(message: { movementX: number; movementY: number }): void {
    ipcRenderer.send("input:mouse-move-send", message);
  },
  inputMouseButton(name: string, down: boolean): Promise<boolean> {
    return ipcRenderer.invoke("input:mouse-button", name, down) as Promise<boolean>;
  },
  inputMouseWheel(dy: number): Promise<boolean> {
    return ipcRenderer.invoke("input:mouse-wheel", dy) as Promise<boolean>;
  },
  inputReleaseAll(): Promise<boolean> {
    return ipcRenderer.invoke("input:release-all") as Promise<boolean>;
  },
  /** 掴み解除（フォーカス喪失・切断など）をrendererへ通知する購読。 */
  onInputReleased(listener: (reason: string) => void): () => void {
    const handler = (_event: unknown, reason: string) => listener(reason);
    ipcRenderer.on("input-released", handler);
    return () => {
      ipcRenderer.removeListener("input-released", handler);
    };
  },
  /** renderer側のログをmain経由でファイルへ書く（issue #59）。 */
  logWrite(scope: string, message: string): void {
    ipcRenderer.send("log-write", scope, message);
  },
  /** ログファイルのパスを返す（issue #59）。 */
  getLogPath(): Promise<string> {
    return ipcRenderer.invoke("log-path-get") as Promise<string>;
  },
};

contextBridge.exposeInMainWorld("piKvm", api);