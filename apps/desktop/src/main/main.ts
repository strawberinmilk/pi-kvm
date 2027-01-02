/**
 * Electronメインプロセス（issue #6）。
 *
 * - BrowserWindowにcontextIsolationを有効にし、rendererへNode APIを直接出さない
 *   （bridgeはpreload.tsがcontextBridgeで最小限のみ公開する）
 * - 設定（Piのホスト・トークン）を保存する。トークンはsafeStorageで暗号化して保存する
 * - mainプロセスでConnectionManagerを動かし、TCP接続・自動再接続・heartbeatを管理する
 * - 接続状態とUDC状態をrendererへ転送する
 * - 操作ログをuserData/logs配下のファイルへ書き出す（issue #59）
 */

import { app, BrowserWindow, Menu, ipcMain, safeStorage } from "electron";
import * as fs from "fs";
import * as path from "path";
import { ConnectionManager, type ConnectionStatus } from "./connection";
import { discoverHosts, type DiscoveredHost } from "./mdns";
import {
  KeyboardTracker,
  MouseThrottler,
  makeMouseFrame,
} from "./input";
import { createLogger } from "./logger";
import {
  LAG_INTERVAL_MS,
  LAG_REPORT_INTERVAL,
  createLagMonitor,
  formatUnhandledError,
} from "./diagnostics";

const DEFAULT_PORT = 8765;
const SETTINGS_FILE = "settings.json";

// 実機確認用ログ（issue #59）。トークン等の秘密情報は書かない。
const logger = createLogger(() => app.getPath("userData"));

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

// 入力掴み状態（issue #7）。掴んでいる間はキーボード・マウス入力をターゲットPiへ流す。
let keyboard: KeyboardTracker | null = null;
let mouseThrottler: MouseThrottler | null = null;
let inputGrabbed = false;

/**
 * イベントループ遅延の計測（issue #65）。
 *
 * 1秒間隔のsetIntervalでActualと経過時間のずれを集計し、
 * 遅延が増えているかを一定tickごと（遅延行は100ms超のみ）に
 * ログへ流す。書き込み自体は間引きされるので、計測が原因の
 * 固まりにならない。
 */
const lagMonitor = createLagMonitor({
  intervalMs: LAG_INTERVAL_MS,
  reportInterval: LAG_REPORT_INTERVAL,
  now: () => performance.now(),
  record: (message) => logger.write("lag", message),
});

// 未処理の例外・Promises拒否をそのまま流さない（issue #65）。
// ログに残して原因を特定できるようにし、未処理rejectionは従来どおり
// 握り潰さずエラーとして扱い、uncaughtExceptionはログ後に終了する。
process.on("uncaughtException", (error) => {
  logger.write("error", `uncaughtException: ${formatUnhandledError(error)}`);
});
process.on("unhandledRejection", (reason) => {
  logger.write("error", `unhandledRejection: ${formatUnhandledError(reason)}`);
});

function pushStatus(status: ConnectionStatus): void {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("connection-status", status);
  }
}

/** 接続状態をファイルログへ残す（秘密情報は含めない） */
function logStatus(status: ConnectionStatus): void {
  logger.write(
    "connection",
    `状態=${status.state} target=${status.target} udc=${status.udcState ?? "-"} ` +
      `failures=${status.failures} retryInMs=${status.retryInMs}` +
      (status.lastError !== null ? ` lastError=${status.lastError}` : ""),
  );
}

/**
 * 全キー／全ボタンを離す（フォーカス喪失・掴み解除・切断時）。
 * rendererには理由を通知してUI側の状態（枠表示など）も解除させる。
 */
function releaseAllInput(reason: string): void {
  if (!inputGrabbed) return;
  // 座標保持のまま最終reportを送ってからタイマーを破棄する（位置の紛失防止）。
  mouseThrottler?.flushNow();
  keyboard?.releaseAll();
  keyboard = null;
  mouseThrottler = null;
  inputGrabbed = false;
  logger.write("input", `入力解放 reason=${reason}`);
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("input-released", reason);
  }
}

/**
 * 相対座標（movementX/Y）を蓄積のうえ、8msサイクルで相対HID reportとして送る。
 * 動画表示枠の計算やクライアント座標→絶対座標変換は行わない（issue #36）。
 */
function sendMouseMove(message: { movementX: number; movementY: number }): void {
  if (mouseThrottler === null) return;
  mouseThrottler.move(message.movementX, message.movementY);
}

function startManager(settings: Settings): void {
  if (manager !== null) {
    manager.stop();
    manager = null;
  }
  if (settings.host === "") {
    // ホスト未設定では接続しない
    logger.write("connection", "接続停止（ホスト未設定）");
    return;
  }
  const token = decryptToken(settings.tokenEncrypted);
  manager = new ConnectionManager({
    host: settings.host,
    port: settings.port,
    token,
    heartbeatIntervalMs: 5000,
  });
  manager.onStateChange = (status) => {
    // 切断系状態では全キー／全ボタンを離す
    if (status.state !== "connected") {
      releaseAllInput("disconnected");
    }
    logStatus(status);
    pushStatus(status);
  };
  manager.start();
  pushStatus(manager.status());
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    // メニューバーは常に隠す（フルスクリーン時に表示される問題への対策、issue #59）
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.loadFile(path.join(__dirname, "../renderer.html"));

  // ウィンドウのフォーカス喪失では全キー／全ボタンを離す
  // （離脱キーが届かなくなった側に取り残し続けないようにする）
  win.on("blur", () => releaseAllInput("blur"));

  // フルスクリーン遷移をログへ残す（issue #59）
  win.webContents.on("enter-html-full-screen", () => {
    logger.write("window", "フルスクリーン開始");
  });
  win.webContents.on("leave-html-full-screen", () => {
    logger.write("window", "フルスクリーン終了");
  });

  win.on("closed", () => {
    mainWindow = null;
    releaseAllInput("closed");
    if (manager !== null) {
      manager.stop();
      manager = null;
    }
  });
}

app.whenReady().then(() => {
  // Electronのデフォルトメニューバー（File/Edit/View/Window/Help）を消す（issue #59）
  Menu.setApplicationMenu(null);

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

  // 入力掴みのIPC（issue #7）
  ipcMain.handle("input:grab", (_event, grabbed: boolean): boolean => {
    if (grabbed) {
      if (inputGrabbed || manager === null || manager.status().state !== "connected") {
        // 掴めるのは接続中のときだけ
        return false;
      }
      logger.write("input", "入力掴み");
      // HID reportはmanager経由でPiへ中継する。送信中は離す操作を無視する。
      keyboard = new KeyboardTracker((report) => {
        if (manager !== null) manager.sendHid(report);
      });
      mouseThrottler = new MouseThrottler((buttons, dx, dy, wheel) => {
        if (manager !== null) manager.sendHid(makeMouseFrame(buttons, dx, dy, wheel));
      });
      inputGrabbed = true;
      return true;
    }
    releaseAllInput("ungrab");
    return true;
  });

  ipcMain.handle("input:key", (_event, code: string, down: boolean): boolean => {
    if (!inputGrabbed || keyboard === null) return false;
    if (down) keyboard.press(code);
    else keyboard.release(code);
    return true;
  });

  ipcMain.handle(
    "input:mouse-move",
    (_event, message: { movementX: number; movementY: number }): boolean => {
      if (!inputGrabbed || mouseThrottler === null) return false;
      sendMouseMove(message);
      return true;
    },
  );

  // 相対移動の fire-and-forget 版（issue #61）。
  // invoke（Promiseベースのラウンドトリップ）をマウス移動ごとに呼ぶと、
  // DOMのポインターイベント量だけIPCが flood してレンダラーが固まる原因になる。
  // send は返却なしで、合算は renderer 側の rAF + MouseThrottler の 8ms に一本化する。
  ipcMain.on("input:mouse-move-send", (_event, message: { movementX: number; movementY: number }) => {
    if (!inputGrabbed || mouseThrottler === null) return;
    sendMouseMove(message);
  });

  // マウスボタン。nameは"left"|"right"|"middle"|"back"|"forward"|"all"
  ipcMain.handle("input:mouse-button", (_event, name: string, down: boolean): boolean => {
    if (!inputGrabbed || mouseThrottler === null) return false;
    const bits: Record<string, number> = {
      left: 0x01,
      right: 0x02,
      middle: 0x04,
      back: 0x08,
      forward: 0x10,
    };
    const bit = name === "all" ? 0xff : (bits[name] ?? 0);
    if (bit === 0) return false;
    let buttons = mouseThrottler.currentButtons;
    if (down) buttons |= bit;
    else buttons &= ~bit;
    mouseThrottler.setButtons(buttons);
    return true;
  });

  ipcMain.handle("input:mouse-wheel", (_event, dy: number): boolean => {
    if (!inputGrabbed || mouseThrottler === null) return false;
    mouseThrottler.wheel(dy);
    return true;
  });

  ipcMain.handle("input:release-all", (): boolean => {
    releaseAllInput("manual");
    return true;
  });

  // renderer側からログを書くIPC（issue #59）
  ipcMain.on("log-write", (_event, scope: unknown, message: unknown) => {
    logger.write(
      typeof scope === "string" ? scope : "renderer",
      typeof message === "string" ? message : String(message),
    );
  });

  // ログファイルの場所をrendererへ返す（画面に表示して実機確認用）
  ipcMain.handle("log-path-get", () => logger.filePath());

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

  // イベントループ遅延の計測（issue #65）
  lagMonitor.start();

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
  lagMonitor.stop();
  if (process.platform !== "darwin") {
    app.quit();
  }
});