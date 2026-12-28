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
  inputMouseMove(message: {
    containerWidth: number;
    containerHeight: number;
    sourceWidth: number;
    sourceHeight: number;
    clientX: number;
    clientY: number;
  }): Promise<boolean> {
    return ipcRenderer.invoke("input:mouse-move", message) as Promise<boolean>;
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
};

contextBridge.exposeInMainWorld("piKvm", api);