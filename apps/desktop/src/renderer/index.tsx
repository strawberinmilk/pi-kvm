/**
 * レンダラー（React）。issue #6、issue #7（入力掴み）。
 *
 * - カメラデバイス一覧からキャプチャデバイスを選びgetUserMediaで表示する
 *   （選択はlocalStorageへ保存し、次回復元する。映像はアスペクト比を保ってレターボックス表示）
 * - 映像クリックで入力を掴み、Ctrl+Alt+Shift+Escで解除する。掴んでいる間は
 *   キーボード・マウス入力をターゲットPiへ流し、枠表示とローカルカーソルで状態を明示する
 * - 設定画面: Piのホスト（手入力とmDNS発見）、トークン
 * - 接続状態とUDC状態の表示（mainプロセスが管理するTCP接続の結果）
 */

import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ConnectionStatus, DiscoveredHost } from "./types";

const DEVICE_STORAGE_KEY = "pi-kvm.camera-device";
const CAMERA_STREAM_STORAGE_KEY = "pi-kvm.camera-active";

const STATE_LABELS: Record<string, string> = {
  disconnected: "未接続",
  connecting: "接続中…",
  connected: "接続済み",
  "waiting-retry": "再接続待ち",
};

function ConnectionPanel({ status }: { status: ConnectionStatus }): React.JSX.Element {
  return (
    <section className="panel">
      <h2>接続状態</h2>
      <dl>
        <dt>状態</dt>
        <dd data-testid="connection-state">{STATE_LABELS[status.state] ?? status.state}</dd>
        <dt>接続先</dt>
        <dd>{status.target === "" ? "（未設定）" : status.target}</dd>
        <dt>UDC状態</dt>
        <dd>{status.udcState ?? "（未取得）"}</dd>
        {status.state === "waiting-retry" && (
          <>
            <dt>再試行まで</dt>
            <dd>{Math.round(status.retryInMs / 1000)}秒（失敗{status.failures}回目）</dd>
          </>
        )}
        {status.lastError !== null && (
          <>
            <dt>直近のエラー</dt>
            <dd>{status.lastError}</dd>
          </>
        )}
      </dl>
    </section>
  );
}

function CameraPanel({ connected }: { connected: boolean }): React.JSX.Element {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [grabbed, setGrabbed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoBoxRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);

  // main側でフォーカス喪失・切断などにより掴みが解除されたらUI側も戻す
  useEffect(() => {
    const unsubscribe = window.piKvm.onInputReleased(() => setGrabbed(false));
    return unsubscribe;
  }, []);

  // デバイス一覧の更新
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mediaDevices = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) {
          return;
        }
        const cameras = mediaDevices.filter((d) => d.kind === "videoinput");
        setDevices(cameras);
        // 保存済みの選択を復元する（まだ一覧が取れていない場合もidは保持しておく）
        const saved = localStorage.getItem(DEVICE_STORAGE_KEY);
        if (saved !== null) {
          setSelectedId(saved);
        }
        // 保存済みの選択を優先して映像を開始する
        const savedActive = localStorage.getItem(CAMERA_STREAM_STORAGE_KEY);
        const initial = savedActive !== null ? savedActive : saved;
        if (initial !== null) {
          setSelectedId(initial);
          startCamera(initial);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function startCamera(deviceId: string): void {
    // 前のストリームを止める
    if (activeStreamRef.current !== null) {
      activeStreamRef.current.getTracks().forEach((t) => t.stop());
      activeStreamRef.current = null;
    }
    setError(null);
    (async () => {
      try {
        const newStream = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: deviceId } },
        });
        activeStreamRef.current = newStream;
        setStream(newStream);
        // 選択を保存して次回復元する
        localStorage.setItem(DEVICE_STORAGE_KEY, deviceId);
        localStorage.setItem(CAMERA_STREAM_STORAGE_KEY, deviceId);
        if (videoRef.current !== null) {
          videoRef.current.srcObject = newStream;
        }
      } catch (err) {
        setStream(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }

  function onSelectChange(event: React.ChangeEvent<HTMLSelectElement>): void {
    const id = event.target.value;
    setSelectedId(id);
    if (id !== "") {
      startCamera(id);
    }
  }

  /** 映像ボックス内のクライアント座標でマウス移動を送る（ローカルカーソルも即時描画）。 */
  function sendPointer(clientX: number, clientY: number): void {
    const video = videoRef.current;
    const box = videoBoxRef.current;
    if (video === null || box === null) return;
    const rect = box.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    void window.piKvm.inputMouseMove({
      containerWidth: rect.width,
      containerHeight: rect.height,
      // 映像の実解像度が未取得の間は表示矩形をソースとする
      sourceWidth: video.videoWidth > 0 ? video.videoWidth : rect.width,
      sourceHeight: video.videoHeight > 0 ? video.videoHeight : rect.height,
      clientX: x,
      clientY: y,
    });
    const cursor = cursorRef.current;
    if (cursor !== null) {
      cursor.style.left = `${x}px`;
      cursor.style.top = `${y}px`;
    }
  }

  /** 特殊キー（Ctrl+Alt+Del、Winキー等）をpush→releaseで送る。 */
  async function sendKeySequence(codes: string[]): Promise<void> {
    for (const code of codes) {
      await window.piKvm.inputKey(code, true);
    }
    for (const code of [...codes].reverse()) {
      await window.piKvm.inputKey(code, false);
    }
  }

  async function onToggleGrab(): Promise<void> {
    const ok = await window.piKvm.inputGrab(!grabbed);
    setGrabbed(ok && !grabbed);
  }

  async function onRelease(): Promise<void> {
    await window.piKvm.inputReleaseAll();
    setGrabbed(false);
  }

  // 掴んでいる間だけ、window全体からキーボード・マウス入力を吸い上げる
  useEffect(() => {
    if (!grabbed) return;

    const BUTTON_NAMES: Record<number, string> = {
      0: "left",
      2: "right",
      1: "middle",
      3: "back",
      4: "forward",
    };

    const onPointerMove = (event: PointerEvent): void => {
      event.preventDefault();
      sendPointer(event.clientX, event.clientY);
    };
    const onPointerDown = (event: PointerEvent): void => {
      event.preventDefault();
      const name = BUTTON_NAMES[event.button];
      if (name !== undefined) void window.piKvm.inputMouseButton(name, true);
      sendPointer(event.clientX, event.clientY);
    };
    const onPointerUp = (event: PointerEvent): void => {
      event.preventDefault();
      const name = BUTTON_NAMES[event.button];
      if (name !== undefined) void window.piKvm.inputMouseButton(name, false);
      sendPointer(event.clientX, event.clientY);
    };
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      // deltaYの符号だけ送る（間引かれても合算される。下スクロールは負）
      void window.piKvm.inputMouseWheel(-Math.sign(event.deltaY));
      sendPointer(event.clientX, event.clientY);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      // 掴み解除はローカルで受ける（ターゲットへは流さない）
      if (event.ctrlKey && event.altKey && event.shiftKey && event.code === "Escape") {
        event.preventDefault();
        void onRelease();
        return;
      }
      event.preventDefault();
      void window.piKvm.inputKey(event.code, true);
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      event.preventDefault();
      void window.piKvm.inputKey(event.code, false);
    };

    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("wheel", onWheel);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("keyup", onKeyUp, true);

    // Keyboard Lock APIが使える環境では、掴んでいる間ブラウザのショートカットを無効化する試行
    const nav = navigator as Navigator & {
      keyboard?: { lock(codes: string[]): void; unlock(): void };
    };
    if (nav.keyboard !== undefined) {
      try {
        nav.keyboard.lock(["Code"]);
      } catch {
        // 使えない環境は無視する（Ctrl+Alt+Shift+EscはJS側で処理する）
      }
    }

    return () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("wheel", onWheel);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("keyup", onKeyUp, true);
      if (nav.keyboard !== undefined) {
        try {
          nav.keyboard.unlock();
        } catch {
          // noop
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grabbed]);

  return (
    <section className="panel">
      <h2>カメラ映像</h2>
      <label>
        キャプチャデバイス
        <select value={selectedId} onChange={onSelectChange}>
          <option value="">（選択しない）</option>
          {devices.map((device) => (
            <option key={device.deviceId} value={device.deviceId}>
              {device.label === "" ? `カメラ (${device.deviceId.slice(0, 8)})` : device.label}
            </option>
          ))}
        </select>
      </label>
      {/* 映像クリックで入力を掴む。掴んでいる間は枠表示＋ローカルカーソルで状態を明示する */}
      <div
        className={grabbed ? "video-box grabbed" : "video-box"}
        ref={videoBoxRef}
        title={grabbed ? "掴み中（Ctrl+Alt+Shift+Escで解除）" : undefined}
      >
        <video ref={videoRef} autoPlay playsInline muted className="video-letterbox" />
        <div className="grab-cursor" ref={cursorRef} />
      </div>
      <div className="row">
        <button type="button" onClick={onToggleGrab} disabled={!connected}>
          {grabbed ? "入力を解除" : connected ? "入力を掴む" : "接続中に利用可"}
        </button>
        <button type="button" onClick={() => void sendKeySequence(["ControlLeft", "AltLeft", "Delete"])} disabled={!grabbed}>
          Ctrl+Alt+Del
        </button>
        <button type="button" onClick={() => void sendKeySequence(["MetaLeft"])} disabled={!grabbed}>
          Winキー
        </button>
      </div>
      {grabbed && <p className="note">掴み中: Ctrl+Alt+Shift+Escで解除／ターゲット側のIMEは英語配列（直接入力）に設定してください。</p>}
      {!grabbed && !connected && <p className="note">入力を掴むにはPiへの接続が必要です。</p>}
      {error !== null && <p className="error">{error}</p>}
    </section>
  );
}

function SettingsPanel(): React.JSX.Element {
  const [host, setHost] = useState("");
  const [port, setPort] = useState("8765");
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredHost[]>([]);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const settings = await window.piKvm.getSettings();
        setHost(settings.host);
        setPort(String(settings.port));
        setHasToken(settings.hasToken);
      } catch (err) {
        setDiscoverError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, []);

  async function onDiscover(): Promise<void> {
    setDiscoverError(null);
    try {
      const hosts = await window.piKvm.discoverHosts();
      setDiscovered(hosts);
      if (hosts.length === 0) {
        setMessage("mDNSで発見できませんでした。ホストを手入力してください。");
      } else {
        setMessage(`${hosts.length}件発見しました。`);
      }
    } catch (err) {
      setDiscoverError(err instanceof Error ? err.message : String(err));
    }
  }

  async function onSave(): Promise<void> {
    const parsedPort = Number.parseInt(port, 10);
    if (!Number.isFinite(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
      setMessage("ポート番号が不正です。");
      return;
    }
    const result = await window.piKvm.saveSettings(host, parsedPort, token === "" ? null : token);
    setHasToken(result.hasToken);
    setToken("");
    setMessage("設定を保存し、接続を開始しました。");
  }

  return (
    <section className="panel">
      <h2>設定</h2>
      <label>
        Piのホスト
        <input type="text" value={host} onChange={(e) => setHost(e.target.value)} placeholder="例: raspberrypi.local" />
      </label>
      <label>
        ポート
        <input type="number" value={port} onChange={(e) => setPort(e.target.value)} />
      </label>
      <button type="button" onClick={onDiscover}>
        mDNSで発見
      </button>
      {discovered.length > 0 && (
        <ul className="discovered">
          {discovered.map((found) => (
            <li key={`${found.address}:${found.port}`}>
              <button
                type="button"
                onClick={() => {
                  setHost(found.address);
                  setPort(String(found.port));
                }}
              >
                {found.name} → {found.address}:{found.port} を選択
              </button>
            </li>
          ))}
        </ul>
      )}
      <label>
        トークン {hasToken && "（保存済み）"}
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="変更する場合のみ入力" />
      </label>
      <button type="button" onClick={onSave}>
        保存して接続
      </button>
      {message !== null && <p>{message}</p>}
      {discoverError !== null && <p className="error">{discoverError}</p>}
    </section>
  );
}

export function App(): React.JSX.Element {
  const [status, setStatus] = useState<ConnectionStatus | null>(null);

  useEffect(() => {
    const unsubscribe = window.piKvm.onStatus((next) => setStatus(next));
    window.piKvm.getStatus().then((current) => setStatus(current));
    return unsubscribe;
  }, []);

  return (
    <main className="app">
      <h1>pi-kvm</h1>
      {status !== null && <ConnectionPanel status={status} />}
      <CameraPanel connected={status !== null && status.state === "connected"} />
      <SettingsPanel />
    </main>
  );
}

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(<App />);
}

export {};