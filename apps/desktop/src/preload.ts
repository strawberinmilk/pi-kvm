// プリロードスクリプト。レンダラーからメインプロセスへのbridgeを用意するスキャフォールド。
import { contextBridge } from "electron";

// TODO: Piデモンへの送信API（packages/protocolのInputEvent）を公開する
contextBridge.exposeInMainWorld("piKvm", {
  ping: () => "pong",
});

export {};
