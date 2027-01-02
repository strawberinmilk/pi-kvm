# 調査用: フルスクリーン映像とマウス固まりの詳細ログを追加する

Closes #65

## 概要

#63（固まる）と #64（映像拡大）の修正に先立ち、原因を特定できる詳細ログを追加する。
**修正はせず、計測だけを追加する。**

- フルスクリーン映像まわりの状態（ウィンドウサイズ・表示サイズ・実解像度・devicePixelRatio）を記録
- マウス固まりまわりの処理時間（pointermove 受信〜送信の IPC 往復）を集計して記録
- レンダラーのフレーム間隔・イベントループ遅延・映像フレームの進み方という「止まり方」の指標を記録
- 未処理例外 / unhandledRejection をログに残す

## 実装内容

### 1. メインプロセス側（`diagnostics.ts` 新規追加）

- `createLagMonitor()`: `setInterval` の発射間隔を `performance.now()` と比較して
  イベントループ遅延を集計。10 秒ごとに「件数 / 平均 / 最大 / しきい値超件数」を
  スコープ `lag` で 1 行記録（間引き）
- `formatUnhandledError()`: エラーオブジェクトを `name: message` に整形
- `main.ts` で `process.on("uncaughtException")` / `process.on("unhandledRejection")` を
  登録し、握り潰さず `error` スコープで記録（uncaughtException は記録後に終了）
- lag モニタは `app.whenReady()` で起動し、`window-all-closed` で停止

### 2. レンダラー側（`renderer/index.tsx`）

映像まわり（スコープ `video-metrics` / `grab-metrics`）:

- 記録する値: ウィンドウサイズ（innerWidth/Height・outerWidth/Height）、
  ウィンドウ screenX/Y、映像要素の表示サイズ（clientWidth/Height、CSS 上）、
  映像の実解像度（videoWidth/videoHeight）、親コンテナのサイズ、devicePixelRatio
- 記録タイミング: リサイズ時（200ms スロットル）、フルスクリーン遷移時（300ms 遅延）、
  グラブ開始直後とその後 1 秒おき（5 秒間 → 遷移直後だけ小さいのかずっと小さいのか判別可能）

マウス固まりまわり:

- pointermove 受信から送信完了までの時間を計測し、**1 秒ごとに集計**
  （件数 / 最大処理時間 / 最大 IPC 送信時間）をスコープ `mousemove` で記録
- `requestAnimationFrame` のフレーム間隔を集計。100ms 超の長いフレームは即時記録、
  1 秒ごとの集計（最大フレーム間隔 / 平均 / フレーム数）もスコープ `frame` で記録
- 映像フレームの進み: 1 秒ごとに `currentTime` / `readyState` をスコープ
  `video-progress` で記録し、受信・描画が止まっていなかったか判別可能
- window 単位の `error` / `unhandledrejection` ハンドラをスコープ `error` で記録

### 3. 固まり防止の設計

- 集計 + 間引き（1 秒 / 10 秒バッチ）で書き込み回数を抑える
- 既存 IPC `log-write` 経由で `userData/logs/kvm-YYYY-MM-DD.log` に追記
  （ロガー側で非同期書き込み・サニタイズ済み）
- 記録するキーの内容やトークン等の秘密情報は含めない（サイズ・時間・カウンタのみ）

## テスト

- `diagnostics.test.ts` 新規追加（LagAggregator の集計 / しきい値判定、
  formatLagReport、createLagMonitor の fake timer 動作、formatUnhandledError）

## テストゲート

```sh
docker compose run --rm gate
```

**結果**: ✅ 成功

- TypeScript 型チェック・テスト・ビルド: desktop 75/75 テスト（15 スイート、diagnostics 含む）パス
- シェル構文チェック（shellcheck）: パス
- Python テスト: 90 tests OK

## 変更ファイル

- `apps/desktop/src/main/diagnostics.ts` — イベントループ遅延モニタ（新規）
- `apps/desktop/src/main/diagnostics.test.ts` — モニタのテスト（新規）
- `apps/desktop/src/main/main.ts` — lag モニタ起動/停止・未処理例外ハンドラ追加
- `apps/desktop/src/renderer/index.tsx` — 映像メトリクス / マウス集計 / フレーム統計 / 映像進捗の記録
- `apps/desktop/package.json` — テストスクリプトに diagnostics.test.js 追加

## 実機確認チェックリスト

- [ ] `userData/logs/kvm-YYYY-MM-DD.log` にスコープ `video-metrics` /
      `grab-metrics` / `mousemove` / `frame` / `video-progress` / `lag` / `error`
      の行が記録される
- [ ] フルスクリーン遷移前後で映像の表示サイズと実解像度の記録を比較できる
- [ ] マウス操作中に `mousemove` の 1 秒集計（件数・最大処理時間）が流れる
- [ ] 固まり時に `lag`（イベントループ遅延）と `video-progress`（currentTime の進み）で
      原因側（レンダラー / メイン / 映像受信）を切り分けられる
- [ ] ログ追加自体が動作を遅くしない（固まり引入りのログにならない）
