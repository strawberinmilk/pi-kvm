// Electronメインプロセス。スキャフォールド（詳細は親issue #1を参照）。
import { app, BrowserWindow } from "electron";

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    webPreferences: {
      preload: `${__dirname}/preload.js`,
    },
  });
  // TODO: 映像表示（カメラ入力）の描画画面を実装する
  win.loadFile(`${__dirname}/index.html`);
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
