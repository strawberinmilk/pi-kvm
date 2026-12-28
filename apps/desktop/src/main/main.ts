/**
 * Electronメインプロセス（issue #6）。
 *
 * - BrowserWindowにcontextIsolationを有効にし、rendererへNode APIを直接出さない
 *   （bridgeはpreload.tsがcontextBridgeで最小限のみ公開する）
 * - 設定（Piのホスト・トークン）を保存する。トークンはsafeStorageで暗号化して保存する
 * - mainプロセスでConnectionManagerを動かし、TCP接続・自動再接続・heartbeatを管理する
 * - 接続状態とUDC状態をrendererへ転送する
 */

import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import * as fs from "fs";
import * as path from "path";
import { ConnectionManager, type ConnectionStatus } from "./connection";
import { discoverHosts, type DiscoveredHost } from "./mdns";

const DEFAULT_PORT = 8765;
const SETTINGS_FILE = "settings.json";

interface Settings {
  host: string;
  port: number;
  /** safeStorageで暗号化したトークンのBase64。未設定ならnull。 */
  tokenEncrypted: string | null;
}

function settingsPath(): string {
  return path.join(app.getPath("userData"), SETTINGS_FILE);
}

function loadSettings(): Settings {
  const file = settingsPath();
  if (!fs.existsSync(file)) {
    return { host: "", port: DEFAULT_PORT, tokenEncrypted: null };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Settings>;
    return {
      host: typeof raw.host === "string" ? raw.host : "",
      port: typeof raw.port === "number" ? raw.port : DEFAULT_PORT,
      tokenEncrypted: typeof raw.tokenEncrypted === "string" ? raw.tokenEncrypted : null,
    };
  } catch {
    return { host: "", port: DEFAULT_PORT, tokenEncrypted: null };
  }
}

function saveSettings(settings: Settings): void {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2), "utf8");
}

function decryptToken(tokenEncrypted: string | null): string {
  if (tokenEncrypted === null || !safeStorage.isEncryptionAvailable()) {
    return "";
  }
  try {
    return safeStorage.decryptString(Buffer.from(tokenEncrypted, "base64"));
  } catch {
    return "";
  }
}

let manager: ConnectionManager | null = null;
let mainWindow: BrowserWindow | null = null;

function pushStatus(status: ConnectionStatus): void {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("connection-status", status);
  }
}

function startManager(settings: Settings): void {
  if (manager !== null) {
    manager.stop();
    manager = null;
  }
  if (settings.host === "") {
    // ホスト未設定では接続しない
    return;
  }
  const token = decryptToken(settings.tokenEncrypted);
  manager = new ConnectionManager({
    host: settings.host,
    port: settings.port,
    token,
    heartbeatIntervalMs: 5000,
  });
  manager.onStateChange = pushStatus;
  manager.start();
  pushStatus(manager.status());
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.loadFile(path.join(__dirname, "../renderer.html"));

  win.on("closed", () => {
    mainWindow = null;
    if (manager !== null) {
      manager.stop();
      manager = null;
    }
  });
}

app.whenReady().then(() => {
  // 設定IPC
  ipcMain.handle("settings-get", () => {
    const settings = loadSettings();
    return {
      host: settings.host,
      port: settings.port,
      // トークン自体はrendererへ平文で渡さない（保存済みか否かだけ返す）
      hasToken: settings.tokenEncrypted !== null,
    };
  });

  ipcMain.handle("settings-save", (_event, host: string, port: number, token: string | null) => {
    const prev = loadSettings();
    const tokenEncrypted =
      token === null || token === ""
        ? null
        : safeStorage.isEncryptionAvailable()
          ? safeStorage.encryptString(token).toString("base64")
          : null;
    const settings: Settings = {
      host,
      port,
      // トークンを省略した場合は既存の暗号文を維持する
      tokenEncrypted: tokenEncrypted ?? prev.tokenEncrypted,
    };
    saveSettings(settings);
    startManager(settings);
    return { hasToken: settings.tokenEncrypted !== null };
  });

  ipcMain.handle("settings-clear-token", () => {
    const prev = loadSettings();
    const settings: Settings = { host: prev.host, port: prev.port, tokenEncrypted: null };
    saveSettings(settings);
    return { hasToken: false };
  });

  // mDNS発見IPC
  ipcMain.handle("mdns-discover", async (): Promise<DiscoveredHost[]> => {
    return discoverHosts();
  });

  // 接続状態の参照IPC
  ipcMain.handle("connection-status-get", (): ConnectionStatus => {
    return manager === null
      ? {
          state: "disconnected",
          target: "",
          udcState: null,
          lastError: null,
          retryInMs: 0,
          failures: 0,
        }
      : manager.status();
  });

  createWindow();

  // 起動時に保存済み設定で接続を開始する
  startManager(loadSettings());

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (manager !== null) {
    manager.stop();
    manager = null;
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});