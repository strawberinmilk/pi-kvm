/**
 * レンダラー（React）。issue #6、issue #7（入力掴み）、issue #36（マウス相対座標化）、issue #49（RDP風上部バー）、issue #54（フルスクリーン維持）、issue #55（Keyboard Lock API）。
 *
 * - カメラデバイス一覧からキャプチャデバイスを選びgetUserMediaで表示する
 *   （選択はlocalStorageへ保存し、次回復元する。映像はアスペクト比を保ってレターボックス表示）
 * - 映像クリックで入力を掴み、Ctrl+Alt+Shift+Escで解除する。掴んでいる間は
 *   キーボード・マウス入力をターゲットPiへ流し、枠表示で状態を明示する
 * - マウスはポインターロック＋相対座標（issue #36）: 掴み始めるとカーソルを固定・非表示にし、
 *   movementX/Y（感度係数倍）を相対移動量として送る。グラブ中はフルスクリーン化する
 * - RDP風上部バー（issue #49）: 上方向へのマウス移動蓄積でバーを表示する。
 *   バー表示中はターゲットへ入力を流さず、入力解放・Ctrl+Alt+Del・接続状態を確認できる。
 *   下方向移動（一定量）でバーを非表示に戻す。
 * - issue #54: フルスクリーン/ポインターロック/グラブ状態の整合性を保証する。
 *   - grabbed/barVisible のrefを同期し、イベントハンドラで最新値を参照する
 *   - barVisible変化でグラブセッションを再構築しない（deps=[grabbed]のみ）
 *   - fullscreenchange/pointerlockerror を監視し、不整合時は releaseGrab() で一元的に解放
 *   - enterFullscreen()成否で、失敗時グラブ自体を解除する
 * - issue #55: Keyboard Lock APIでメイン機側のOSショートカット（Winキーでスタートメニュー等）を無効化。
 *   MetaLeft/MetaRight/AltLeft/AltRight/Tab/Escapeをロックし、グラブ中にこれらのキーが
 *   メイン機で発動するのを防ぐ。Keyboard Lock APIはChromium 110+（Electron 26+）で利用可能。
 *   本アプリはElectron 33（Chromium 132）を使用しており対応済み。使えない環境では
 *   JS側のpreventDefaultにフォールバックする。
 * - issue #63: グラブ後マウスが一瞬動いて固まる問題の修正。
 *   原因: (a) フルスクリーン化 *前* にポインターロックを小さいvideo-box要素へ
 *   要求しており、フルスクリーン遷移でロック要素が剥奪され pointermove が
 *   途絶える。(b) 上方向移動蓄積 accumY がグラブ開始前の移動分やロック
 *   再取得の前後でリセットされず、自然な操作でも -200 に達して上部バーが
 *   暗黙に表示され、バー表示中の return により全 pointermove が握り潰され
 *   "固まった" 見える。(c) 閉じるボタンが barVisibleRef を更新しないため
 *   一度バーが出ると入力が戻らない。
 *   対策: ロック対象を document.body に固定し、フルスクリーン化の *後* に
 *   要求する。accumY はロック取得/フルスクリーン化/バー非表示時にリセットし、
 *   移動0のpointermoveで減衰させる。バーの表示/非表示を1関数に集約し
 *   barVisibleRef を必ず同期する。1秒統計にバー表示フラグと無動作回数を追加。
 * - 設定画面: Piのホスト（手入力とmDNS発見）、トークン
 * - 接続状態とUDC状態の表示（mainプロセスが管理するTCP接続の結果）
 * - issue #59: フルスクリーン映像の全画面化（CSS側）・実機確認用ログ。
 *   グラブ/フルスクリーン/ポインターロックの遷移と接続状態をmainプロセス経由で
 *   ログファイル（userData/logs）へ記録する。ログはトークン等の秘密情報を載せない。
 */

import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ConnectionStatus, DiscoveredHost } from "./types";

const DEVICE_STORAGE_KEY = "pi-kvm.camera-device";
const CAMERA_STREAM_STORAGE_KEY = "pi-kvm.camera-active";

/** マウス移動の感度係数（issue #36）。movementX/Y に掛けて相対移動量として送る */
export const MOUSE_SENSITIVITY = 1;

/**
 * Keyboard Lock APIでロックするキーコード（issue #55）。
 *
 * メイン機側でWinキー（MetaLeft/MetaRight）を押すとスタートメニューが開き、
 * 対象PCにも同じWinキーがHIDで届くため両方のスタートが開く問題への対応。
 *
 * ロック対象:
 *   - MetaLeft / MetaRight: Winキー（メイン機のスタートメニュー発動を防ぐ）
 *   - AltLeft / AltRight: Altキー（タスクスイッチャー等の発動を防ぐ）
 *   - Tab: タブ切り替え（ブラウザUIの発動を防ぐ）
 *   - Escape:  Esc（ブラウザUIの発動を防ぐ。ただしCtrl+Alt+Shift+EscはJS側で処理）
 *
 * Keyboard Lock APIはChromium 110+で利用可能。Electron 33（Chromium 132）では対応済み。
 */
export const KEYBOARD_LOCK_CODES = [
  "MetaLeft",
  "MetaRight",
  "AltLeft",
  "AltRight",
  "Tab",
  "Escape",
] as const;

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

/** issue #59: 実機確認用ログ。scopeは付箋（grab/fullscreen等）、messageは秘密情報を載せない。 */
function logWrite(scope: string, message: string): void {
  window.piKvm.logWrite(scope, message);
}

// --- issue #65: フルスクリーン映像とマウス固まりの調査用ログ（計測のみ）---
// ウィンドウサイズ・映像要素の表示/実解像度・devicePixelRatioを1行に記録する。
// 遷移直後と数秒後を比較し、"ずっと小さい"のか"遷移直後だけ小さい"のかを特定する。

interface VideoMetricsTarget {
  clientWidth: number;
  clientHeight: number;
}

function describeBox(box: VideoMetricsTarget | null | undefined): string {
  if (box === null || box === undefined) return "box=null";
  return `box=${box.clientWidth}x${box.clientHeight}`;
}

/** ウィンドウ/映像要素のメトリクスを1行に整形する。秘密情報は含めない。 */
function buildVideoMetricsMessage(
  windowSize: { width: number; height: number },
  dpr: number,
  videoBox: HTMLDivElement | null,
  video: HTMLVideoElement | null,
): string {
  const boxSize = describeBox(videoBox);
  const parentSize = describeBox(videoBox?.parentElement ?? null);
  const videoDisp = describeBox(video);
  const vw = video !== null ? video.videoWidth : 0;
  const vh = video !== null ? video.videoHeight : 0;
  return (
    `window=${windowSize.width}x${windowSize.height} dpr=${dpr} ` +
    `${boxSize} ${parentSize} video=${videoDisp} ` +
    `natural=${vw}x${vh}`
  );
}

/** リサイズ時のメトリクスを1秒間に間引いて記録する（issue #65）。 */
const RESIZE_THROTTLE_MS = 200;

/** グラブ開始直後から数秒後のメトリクスを記録する間隔（issue #65）。 */
const GRAB_METRICS_INTERVAL_MS = 1_000;

/** グラブ開始から何ms間、映像メトリクスを記録するか（issue #65）。 */
const GRAB_METRICS_DURATION_MS = 5_000;

/** レンダラーのフレーム間隔モニタ間隔（issue #65）。 */
const FRAME_STATS_INTERVAL_MS = 1_000;

/** フレーム間隔がこの値を超えたら "long frame" として記録（issue #65）。 */
const LONG_FRAME_THRESHOLD_MS = 100;

// issue #61: グラブ中にマウスを動かすと固まる問題のデバッグ用。
// 相対移動の処理レート（1秒ごと）だけを固定キーで残す。
// 移動量そのものは記録しない（座標・入力量の取得漏れにしないため）。
const POINTER_STATS_INTERVAL_MS = 1_000;

function CameraPanel({ connected, statusLabel }: { connected: boolean; statusLabel: string }): React.JSX.Element {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [grabbed, setGrabbed] = useState(false);
  const [barVisible, setBarVisible] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoBoxRef = useRef<HTMLDivElement | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);
  // issue #49: 上方向へのマウス移動蓄積（正=下、負=上）。バー表示判定に使う
  const accumYRef = useRef(0);
  // issue #54: イベントハンドラが最新値を参照できるようstateと同期するref
  const grabbedRef = useRef(false);
  const barVisibleRef = useRef(false);
  // issue #59: 意図的な解除（入力解放ボタン等）の最中フラグ。
  // exitFullscreen()中に飛ぶ fullscreenchange で releaseGrab() が
  // 二重発火しないようにする（fullscreenchange側の重複処理を防ぐ）。
  const intentionalExitRef = useRef(false);
  // issue #61: pointermove → rAF合算（coalesce）用バッファ。
  // DOMのpointermoveごとにIPCを呼ぶと、高レートなマウス移動で
  // IPCラウンドトリップが堆積してレンダラーが固まる（固まる再現条件）。
  // 1フレーム分の移動量だけ蓄積し、rAFで1回だけfire-and-forget送信する。
  const pendingDxRef = useRef(0);
  const pendingDyRef = useRef(0);
  const pendingRafRef = useRef<number | null>(null);
  // issue #61: デバッグ用統計（固定キーとレートのみ。移動量そのものは記録しない）
  // issue #65: maxEventMs = pointermove 1回の最大処理時間、maxSendMs = IPC送信 1回の最大処理時間
  // issue #63: zeroMoves = movementX/Y が0のpointermove件数（固まりの切り分け用）
  const pointerStatsRef = useRef({
    events: 0,
    sent: 0,
    interval: 0,
    maxEventMs: 0,
    maxSendMs: 0,
    zeroMoves: 0,
  });

  /** 上部バーの表示/非表示を1元で制御し、stateとrefを必ず同期する（issue #49, #63）。
   *  非表示へ戻すときは accumY をリセットし、前の表示中の移動分が
   *  次回のバー表示トリガーに混ざらないようにする。 */
  function hideTopBar(): void {
    barVisibleRef.current = false;
    setBarVisible(false);
    accumYRef.current = 0;
  }

  // main側でフォーカス喪失・切断などにより掴みが解除されたらUI側も戻す
  useEffect(() => {
    const unsubscribe = window.piKvm.onInputReleased(() => {
      grabbedRef.current = false;
      barVisibleRef.current = false;
      setGrabbed(false);
      setBarVisible(false);
      accumYRef.current = 0;
      cancelPointerFlush();
      logWrite("grab", "入力解放（main側）");
    });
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
        // 解像度を指定しないとデフォルトの640x480を掴むため、1920x1080/60fpsをidealで要求する。
        // exactにしないので1080p非対応のデバイスではフォールバックする。
        const newStream = await navigator.mediaDevices.getUserMedia({
          video: {
            deviceId: { exact: deviceId },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 60 },
          },
        });
        activeStreamRef.current = newStream;
        setStream(newStream);

        // 取得できた解像度・fpsを記録する（track settings）
        const track = newStream.getVideoTracks()[0];
        if (track !== undefined) {
          const s = track.getSettings();
          logWrite(
            "camera",
            `取得解像度=${s.width ?? "?"}x${s.height ?? "?"} fps=${s.frameRate ?? "?"} deviceId=${s.deviceId ?? deviceId}`,
          );
        }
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

  /**
   * rAFで蓄積した相対移動量を1回だけfire-and-forget送信する（issue #61）。
   * ipcRenderer.send はPromiseを返さないため、高レートなpointermoveでも
   * IPCラウンドトリップが堆積しない。main側で MouseThrottler（8ms周期）に合算される。
   */
  function flushPointerMoves(): void {
    pendingRafRef.current = null;
    const dx = pendingDxRef.current;
    const dy = pendingDyRef.current;
    pendingDxRef.current = 0;
    pendingDyRef.current = 0;
    if (dx === 0 && dy === 0) return;
    const t0 = performance.now();
    window.piKvm.inputMouseMoveSend({
      movementX: dx * MOUSE_SENSITIVITY,
      movementY: dy * MOUSE_SENSITIVITY,
    });
    const elapsed = performance.now() - t0;
    pointerStatsRef.current.sent += 1;
    if (elapsed > pointerStatsRef.current.maxSendMs) {
      pointerStatsRef.current.maxSendMs = elapsed;
    }
  }

  /** pointermoveから呼ぶ。1フレームにつき最大1回のflushに间引する（issue #61）。 */
  function schedulePointerFlush(): void {
    if (pendingRafRef.current !== null) return;
    pendingRafRef.current = window.requestAnimationFrame(flushPointerMoves);
  }

  /** 蓄積中の移動量とrAFを破棄する。グラブ解除時などに表示を戻す時に呼ぶ（issue #61）。 */
  function cancelPointerFlush(): void {
    if (pendingRafRef.current !== null) {
      window.cancelAnimationFrame(pendingRafRef.current);
      pendingRafRef.current = null;
    }
    pendingDxRef.current = 0;
    pendingDyRef.current = 0;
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

  /** ポインターロックを要求する。使えない環境（非対応ブラウザ等）は無視する。
   *  issue #63: ロック対象を document.body に固定する。以前は小さい
   *  video-box（640x480）を向いていたため、フルスクリーン遷移時の
   *  ロック剥奪で pointermove が途絶える原因になっていた。
   *  呼び出しタイミングは「フルスクリーン化の *後* 」に限定する
   *  （onToggleGrab 参照）。 */
  function requestPointerLock(): void {
    const target = document.body;
    try {
      // TS 5.7+ では Promise<void> を返す場合がある。catchで握りつぶす
      const result = target.requestPointerLock();
      if (result instanceof Promise) {
        result
          .then(() => {
            logWrite("pointerlock", "ロック取得成功");
          })
          .catch(() => {
            // ポインターロック失敗時は後で fullscreenchange/pointerlockerror で対応
            logWrite("pointerlock", "ロック取得失敗（要求拒否）");
          });
      }
    } catch {
      // 同期的に失敗した場合もそのまま（相対移動量はmovementX/Yで入る）
    }
  }

  /** 掴み始めると映像をフルスクリーン化する（issue #36, #48, #54）。
   *  video-box を直接フルスクリーン対象にすることで、映像が画面いっぱいにExpandされる。
   *  成否を返すので、失敗時は呼び出し側で releaseGrab() できる。 */
  async function enterFullscreen(): Promise<boolean> {
    const target = videoBoxRef.current ?? document.documentElement;
    try {
      if (document.fullscreenElement === null) {
        await target.requestFullscreen();
      }
      const ok = document.fullscreenElement !== null;
      logWrite("fullscreen", ok ? "フルスクリーン開始" : "フルスクリーン化失敗（要素不正）");
      return ok;
    } catch {
      logWrite("fullscreen", "フルスクリーン化失敗（要求拒否）");
      return false;
    }
  }

  /** 解除時はポインターロックとフルスクリーンを戻す。 */
  function exitFullscreenAndLock(): void {
    if (document.pointerLockElement !== null) {
      document.exitPointerLock();
    }
    if (document.fullscreenElement !== null) {
      intentionalExitRef.current = true;
      void document.exitFullscreen().finally(() => {
        intentionalExitRef.current = false;
      });
    }
  }

  /** 一元的にグラブを解放する（issue #54）。 fullscreenchange/pointerlockerror 検知時にも呼ぶ。 */
  function releaseGrab(reason: string): void {
    grabbedRef.current = false;
    barVisibleRef.current = false;
    setGrabbed(false);
    setBarVisible(false);
    accumYRef.current = 0;
    cancelPointerFlush();
    logWrite("grab", `グラブ解除（reason: ${reason}）`);
    void window.piKvm.inputReleaseAll();
    exitFullscreenAndLock();
  }

  async function onToggleGrab(): Promise<void> {
    const ok = await window.piKvm.inputGrab(!grabbed);
    const next = ok && !grabbed;
    grabbedRef.current = next;
    setGrabbed(next);
    if (next) {
      accumYRef.current = 0;
      logWrite("grab", "グラブ開始");
      // issue #63: フルスクリーン化を先に行い、その *後* にポインターロックを
      // 要求する。以前はロック（video-box宛）→フルスクリーンの順で、
      // フルスクリーン遷移でロック要素が剥奪され pointermove が途絶えていた。
      // document.body 宛のロックなのでフルスクリーン要素が入れ替わっても
      // document bodyからの伝播で取り切れる。
      const fullscreenOk = await enterFullscreen();
      if (!fullscreenOk) {
        // フルスクリーン化に失敗したらグラブ自体を解除（issue #54: 不整合を防ぐ）
        releaseGrab("フルスクリーン化失敗");
        return;
      }
      requestPointerLock();
    } else {
      barVisibleRef.current = false;
      setBarVisible(false);
      accumYRef.current = 0;
      logWrite("grab", "グラブ解除（reason: ボタン操作）");
      exitFullscreenAndLock();
    }
  }

  async function onRelease(): Promise<void> {
    releaseGrab("上部バー的操作");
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
      // issue #49: バー表示中はマウス移動をターゲットへ流さない（入力フリーズ）
      // issue #54: barVisibleRef で最新値を参照（stateクロージャ回避）
      if (barVisibleRef.current) return;
      // ポインターロック中はmovementX/Yが相対移動量になる（FPSゲーム方式）。
      // issue #61: pointermoveごとにIPCを呼ばず、rAFで合算して1回だけ送る。
      pointerStatsRef.current.events += 1;
      const t0 = performance.now();
      pendingDxRef.current += event.movementX;
      pendingDyRef.current += event.movementY;
      schedulePointerFlush();
      const elapsed = performance.now() - t0;
      if (elapsed > pointerStatsRef.current.maxEventMs) {
        pointerStatsRef.current.maxEventMs = elapsed;
      }
      // --- 以下: 上部バー表示トリガー用の移動蓄積（issue #49, #63）---
      // 移動0のpointermoveはOS/ドライバが送る心拍系的なもの。
      // 無動作回数を数え、移動が再開したらゆっくり減衰させる（issue #63）。
      if (event.movementX === 0 && event.movementY === 0) {
        pointerStatsRef.current.zeroMoves += 1;
        return;
      }
      if (event.movementY >= 0 && accumYRef.current < 0) {
        // 下方向への移動で上方向の蓄積を減衰させる（ drift 抑制）
        accumYRef.current = Math.min(0, accumYRef.current + Math.abs(event.movementY));
      } else {
        // 上方向（negative movementY）を蓄積してバー表示トリガーに使う
        accumYRef.current += event.movementY;
      }
      if (accumYRef.current <= -200) {
        // 上方向に十分な移動があった → バーを表示（蓄積は hideTopBar でリセット）
        barVisibleRef.current = true;
        setBarVisible(true);
        accumYRef.current = 0;
        logWrite("pointer", "バー表示（上方向蓄積 -200 到達）");
        return;
      }
      // 下方向に十分動いたら蓄積を0にリセット（バー非表示時のみ）
      if (accumYRef.current > 100) {
        accumYRef.current = 0;
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      event.preventDefault();
      // issue #49: バー表示中はマウスボタン入力をターゲットへ流さない
      // issue #54: barVisibleRef で最新値を参照
      if (barVisibleRef.current) return;
      const name = BUTTON_NAMES[event.button];
      if (name !== undefined) void window.piKvm.inputMouseButton(name, true);
      // ロックが外れていたら取り直す（クリックで復旧させる）
      if (document.pointerLockElement === null) {
        requestPointerLock();
      }
    };
    const onPointerUp = (event: PointerEvent): void => {
      event.preventDefault();
      // issue #49: バー表示中はマウスボタン入力をターゲットへ流さない
      // issue #54: barVisibleRef で最新値を参照
      if (barVisibleRef.current) return;
      const name = BUTTON_NAMES[event.button];
      if (name !== undefined) void window.piKvm.inputMouseButton(name, false);
    };
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      // issue #49: バー表示中はホイール入力をターゲットへ流さない
      // issue #54: barVisibleRef で最新値を参照
      if (barVisibleRef.current) return;
      // deltaYの符号だけ送る（間引かれても合算される。下スクロールは負）
      void window.piKvm.inputMouseWheel(-Math.sign(event.deltaY));
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      // 掴み解除はローカルで受ける（バー表示中でもターゲットへは流さない）
      if (event.ctrlKey && event.altKey && event.shiftKey && event.code === "Escape") {
        event.preventDefault();
        void onRelease();
        return;
      }
      // issue #49: バー表示中はキー入力をターゲットへ流さない
      // issue #54: barVisibleRef で最新値を参照
      if (barVisibleRef.current) return;
      event.preventDefault();
      void window.piKvm.inputKey(event.code, true);
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      event.preventDefault();
      // issue #49: バー表示中はキーリリースもターゲットへ流さない
      // issue #54: barVisibleRef で最新値を参照
      if (barVisibleRef.current) return;
      void window.piKvm.inputKey(event.code, false);
    };
    // 外部要因（OS等）でポインターロックが外れたらグラブ自体は維持し、ロックを復旧する
    const onPointerLockChange = (): void => {
      if (document.pointerLockElement !== null) {
        // issue #63: ロック（再）取得時はバー表示用の蓄積をリセットする。
        // ロック前後のmovementY系列が別物になるため、残存driftが
        // 次のバー表示トリガーを誤発火させるのを防ぐ。
        accumYRef.current = 0;
        logWrite("pointerlock", "ロック取得（イベント）");
        return;
      }
      if (intentionalExitRef.current) return; // 意図的な解除（issue #59）
      logWrite("pointerlock", "ロック喪失（イベント）");
      if (!grabbedRef.current) return; // すでに解除済みなら何もしない
      requestPointerLock();
    };
    // issue #54: フルスクリーン解除を監視。外部で解除されたらグラブ自体を解除（不整合防止）
    // --- issue #65: フルスクリーン遷移直後のウィンドウ/映像サイズを記録 ---
    // 遷移直後すぐはレイアウト確定前の可能性があるので、300ms後に計測する。
    let fullscreenMetricsTimer: number | null = null;
    const onFullscreenChange = (): void => {
      if (document.fullscreenElement !== null) {
        logWrite("fullscreen", "フルスクリーン開始（イベント）");
        if (fullscreenMetricsTimer !== null) window.clearTimeout(fullscreenMetricsTimer);
        fullscreenMetricsTimer = window.setTimeout(() => {
          fullscreenMetricsTimer = null;
          logWrite(
            "video-metrics",
            `[fullscreen] ${buildVideoMetricsMessage(
              { width: window.innerWidth, height: window.innerHeight },
              window.devicePixelRatio,
              videoBoxRef.current,
              videoRef.current,
            )}`,
          );
        }, 300);
        return;
      }
      logWrite("fullscreen", "フルスクリーン終了（イベント）");
      if (intentionalExitRef.current) return; // 意図的な解除（issue #59: 二重解放防止）
      if (!grabbedRef.current) return;
      releaseGrab("フルスクリーン外部解除");
    };
    // issue #54: ポインターロックエラーを監視。一定時間後に再確認し、復旧しなければ解放
    const onPointerLockError = (): void => {
      logWrite("pointerlock", "エラー（pointerlockerror）");
      if (!grabbedRef.current) return;
      // 1.5秒後にまだロックが取得できていなければグラブ解除
      setTimeout(() => {
        if (grabbedRef.current && document.pointerLockElement === null) {
          releaseGrab("ポインターロック復旧失敗");
        }
      }, 1500);
    };

    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("wheel", onWheel);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("keyup", onKeyUp, true);
    document.addEventListener("pointerlockchange", onPointerLockChange);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("pointerlockerror", onPointerLockError);

    // --- issue #65: フレーム間隔モニタ（rAF） ---
    // requestAnimationFrame を自前ループで回し、フレーム間隔を集計する。
    // 100ms超のフレーム（long frame）の件数と最大値を記録する。
    let frameRafId: number | null = null;
    let frameLastTs = performance.now();
    let frameCount = 0;
    let frameMaxInterval = 0;
    let frameLongFrames = 0;

    function tickFrame(): void {
      const now = performance.now();
      const delta = now - frameLastTs;
      frameLastTs = now;
      frameCount += 1;
      if (delta > frameMaxInterval) frameMaxInterval = delta;
      if (delta > LONG_FRAME_THRESHOLD_MS) frameLongFrames += 1;
      frameRafId = window.requestAnimationFrame(tickFrame);
    }
    frameRafId = window.requestAnimationFrame(tickFrame);

    const frameStatsInterval = window.setInterval(() => {
      logWrite(
        "frame",
        `count=${frameCount} maxMs=${frameMaxInterval.toFixed(1)} longFrames(>${LONG_FRAME_THRESHOLD_MS}ms)=${frameLongFrames}`,
      );
      frameCount = 0;
      frameMaxInterval = 0;
      frameLongFrames = 0;
    }, FRAME_STATS_INTERVAL_MS);

    // --- issue #65: video currentTime 進みチェック ---
    // 1秒ごとに currentTime の値を記録する。進まなければ映像フレームが止まっている。
    const videoProgressInterval = window.setInterval(() => {
      const v = videoRef.current;
      if (v === null || v.readyState === 0) return;
      logWrite("video-progress", `currentTime=${v.currentTime.toFixed(2)} readyState=${v.readyState}`);
    }, 1_000);

    // --- issue #65: リサイズ時の映像メトリクス ---
    let lastResizeLog = 0;
    function onResize(): void {
      const now = Date.now();
      if (now - lastResizeLog < RESIZE_THROTTLE_MS) return;
      lastResizeLog = now;
      logWrite(
        "video-metrics",
        `[resize] ${buildVideoMetricsMessage(
          { width: window.innerWidth, height: window.innerHeight },
          window.devicePixelRatio,
          videoBoxRef.current,
          videoRef.current,
        )}`,
      );
    }
    window.addEventListener("resize", onResize);

    // --- issue #65: グラブ開始直後の映像メトリクス定期記録 ---
    // 直後1回＋5秒間、1秒ごとに計測して "遷移直後だけ小さいのかずっと小さいのか" を判定する。
    const logGrabMetrics = (tag: string): void => {
      logWrite(
        "video-metrics",
        `[${tag}] ${buildVideoMetricsMessage(
          { width: window.innerWidth, height: window.innerHeight },
          window.devicePixelRatio,
          videoBoxRef.current,
          videoRef.current,
        )}`,
      );
    };
    logGrabMetrics("grab-start");
    const grabMetricsInterval = window.setInterval(
      () => logGrabMetrics("grab-metrics"),
      GRAB_METRICS_INTERVAL_MS,
    );
    const grabMetricsStop = window.setTimeout(() => {
      window.clearInterval(grabMetricsInterval);
    }, GRAB_METRICS_DURATION_MS);

    // issue #61: デバッグ用統計。処理レート（固定キー＋回数）だけを記録する。
    // 移動量そのものは載せない。 movementが0の区間は記録しない（ノイズ防止）。
    // issue #65: 最大処理時間（pointermove / IPC send）も記録する。
    // issue #63: zeroMoves（movement0の件数）とバー表示フラグを追加。
    //   bar=true のまま pointermove=0 なら "バーが暗黙表示で塞がっている" 状態を
    //   ログから即時判別できるようにする。
    const statsInterval = window.setInterval(() => {
      const stats = pointerStatsRef.current;
      if (stats.events === 0 && stats.sent === 0) {
        stats.interval = 0;
        return;
      }
      stats.interval = 1;
      logWrite(
        "mousemove",
        `pointermove=${stats.events} send=${stats.sent} zero=${stats.zeroMoves} bar=${barVisibleRef.current ? 1 : 0} maxEventMs=${stats.maxEventMs.toFixed(2)} maxSendMs=${stats.maxSendMs.toFixed(2)}`,
      );
      stats.events = 0;
      stats.sent = 0;
      stats.maxEventMs = 0;
      stats.maxSendMs = 0;
      stats.zeroMoves = 0;
    }, POINTER_STATS_INTERVAL_MS);

    // Keyboard Lock APIでメイン機側のOSショートカットを無効化する（issue #55）。
    // MetaLeft/MetaRight（Winキー）をロックしないと、グラブ中にWinキーを押すと
    // メイン機のスタートメニューと対象PCのスタートメニューの両方が開いてしまう。
    // Keyboard Lock APIはChromium 110+（Electron 26+）で利用可能。
    // 本アプリはElectron 33（Chromium 132）を使用しており対応済み。
    // 使えない環境ではtry-catchで握りつぶし、JS側のpreventDefaultにフォールバックする。
    const nav = navigator as Navigator & {
      keyboard?: { lock(codes: string[]): Promise<boolean>; unlock(): void };
    };
    if (nav.keyboard !== undefined) {
      try {
        // lock()はPromise<boolean>を返す。成功/失敗にかかわらずグラブは継続する。
        // 失敗時はJS側のkeydown preventDefaultにフォールバックする（issue #55）。
        void nav.keyboard.lock([...KEYBOARD_LOCK_CODES]).catch(() => {
          // Keyboard Lock取得失敗。OSショートカットがメイン機で発動する可能性があるが、
          // グラブ自体は継続する（致命的ではない）。
        });
      } catch {
        // Keyboard Lock API自体が使えない環境（Electron 26未満等）。
        // JS側のpreventDefaultで可能な範囲で対応する。
      }
    }

    return () => {
      window.clearInterval(statsInterval);
      cancelPointerFlush();
      window.clearInterval(frameStatsInterval);
      if (frameRafId !== null) window.cancelAnimationFrame(frameRafId);
      window.clearInterval(videoProgressInterval);
      window.removeEventListener("resize", onResize);
      window.clearInterval(grabMetricsInterval);
      window.clearTimeout(grabMetricsStop);
      if (fullscreenMetricsTimer !== null) window.clearTimeout(fullscreenMetricsTimer);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("wheel", onWheel);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("keyup", onKeyUp, true);
      document.removeEventListener("pointerlockchange", onPointerLockChange);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("pointerlockerror", onPointerLockError);
      // 解除時はポインターロックとフルスクリーンを戻す（フェイルセーフ）
      exitFullscreenAndLock();
      if (nav.keyboard !== undefined) {
        try {
          nav.keyboard.unlock();
        } catch {
          // noop
        }
      }
    };
    // issue #54: grabbedのみを依存にする。barVisible変化でセッションを再構築しない。
    // barVisible は barVisibleRef で参照し、イベントハンドラ内で最新値を使う。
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
      {/* 映像クリックで入力を掴む。掴んでいる間はポインターロック＋フルスクリーンで操作する */}
      <div
        className={grabbed ? "video-box grabbed" : "video-box"}
        ref={videoBoxRef}
        title={grabbed ? "掴み中（Ctrl+Alt+Shift+Escで解除）" : undefined}
      >
        <video ref={videoRef} autoPlay playsInline muted className="video-letterbox" />
        {/* issue #49: RDP風上部バー。グラブ中に表示され、入力解放・Ctrl+Alt+Del・接続状態を確認できる */}
        {grabbed && barVisible && (
          <div className="top-bar">
            <span className="top-bar-status">{statusLabel}</span>
            <span className="top-bar-grab">グラブ中</span>
            <button type="button" className="top-bar-btn" onClick={() => void onRelease()}>
              入力解放
            </button>
            <button
              type="button"
              className="top-bar-btn"
              onClick={() => void sendKeySequence(["ControlLeft", "AltLeft", "Delete"])}
            >
              Ctrl+Alt+Del
            </button>
            <button
              type="button"
              className="top-bar-btn"
              onClick={() => hideTopBar()}
            >
              閉じる
            </button>
          </div>
        )}
      </div>
      <div className="row">
        <button type="button" onClick={() => void onToggleGrab()} disabled={!connected}>
          {grabbed ? "入力を解除" : connected ? "入力を掴む" : "接続中に利用可"}
        </button>
        <button type="button" onClick={() => void sendKeySequence(["ControlLeft", "AltLeft", "Delete"])} disabled={!grabbed}>
          Ctrl+Alt+Del
        </button>
        <button type="button" onClick={() => void sendKeySequence(["MetaLeft"])} disabled={!grabbed}>
          Winキー
        </button>
      </div>
      {grabbed && (
        <p className="note">
          掴み中: マウスはポインターロックで相対操作（フルスクリーン）／解除はCtrl+Alt+Shift+Esc／感度は定数MOUSE_SENSITIVITYで調整
        </p>
      )}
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
  // issue #59: 実機確認用ログの保存先を画面に表示する（マネージャー記録）
  const [logPath, setLogPath] = useState<string | null>(null);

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
    void window.piKvm
      .getLogPath()
      .then(setLogPath)
      .catch(() => setLogPath(null));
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
      {logPath !== null && (
        <p className="note">実機確認用ログ: {logPath}（トークン等の秘密情報は記録しない）</p>
      )}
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

  // --- issue #65: 未処理例外・unhandledrejectionをログに残す ---
  // メッセージだけ記録する（秘密情報は載せない）。
  useEffect(() => {
    const onError = (event: ErrorEvent): void => {
      logWrite("error", `uncaught: ${event.message} @ ${event.filename ?? "?"}:${event.lineno ?? 0}`);
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
      const reason = event.reason instanceof Error ? event.reason.message : String(event.reason);
      logWrite("error", `unhandledrejection: ${reason}`);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  }, []);

  return (
    <main className="app">
      <h1>pi-kvm</h1>
      {status !== null && <ConnectionPanel status={status} />}
      <CameraPanel
        connected={status !== null && status.state === "connected"}
        statusLabel={status !== null ? (STATE_LABELS[status.state] ?? status.state) : "未接続"}
      />
      <SettingsPanel />
    </main>
  );
}

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(<App />);
}

export {};