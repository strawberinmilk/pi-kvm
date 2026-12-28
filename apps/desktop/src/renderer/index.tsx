/**
 * レンダラー（React）。issue #6。
 *
 * - カメラデバイス一覧からキャプチャデバイスを選びgetUserMediaで表示する
 *   （選択はlocalStorageへ保存し、次回復元する。映像はアスペクト比を保ってレターボックス表示）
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

function CameraPanel(): React.JSX.Element {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);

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
      {/* アスペクト比を保ったレターボックス表示 */}
      <div className="video-box">
        <video ref={videoRef} autoPlay playsInline muted className="video-letterbox" />
      </div>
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
      <CameraPanel />
      <SettingsPanel />
    </main>
  );
}

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(<App />);
}

export {};