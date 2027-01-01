# フルスクリーン映像の全画面表示・メニューバー非表示・実機確認用ファイルログ

Closes #59

## 概要

#53/#54/#55 反映後の実機確認で残っていた Electron 側の問題を対応した。

- フルスクリーン化してもキャプチャ映像が画面左上のウィンドウサイズのまま小表示される（#53 残問題）
- フルスクリーン時も Electron メニューバー（File/Edit/View/Window/Help）が表示される
- 操作ボタン（入力解放 / Ctrl+Alt+Del / 閉じる）が映像の下に通常レイアウトのまま表示され、画面が押し下げられる
- マウス操作でフルスクリーン / ポインターロックが落ち、状態が不整合になる
- （追加要望）Electron 側のイベントをファイルログに残し、実機確認時に共有できるようにする

## 実装内容

### 1. フルスクリーン映像の全画面表示

`.video-box:fullscreen` と `.video-letterbox`（映像要素）の CSS を追加。
フルスクリーン時は映像ボックスが `100vw × 100vh`・黒背景・flex 中央配置になり、
映像は `object-fit: contain` でアスペクト比を維持したまま画面いっぱいに表示される。

### 2. メニューバー非表示

`BrowserWindow` に `autoHideMenuBar: true` を指定し、あわせて
`Menu.setApplicationMenu(null)` でアプリメニュー自体を無効化した。

### 3. 操作ボタンのオーバーレイ化

`.top-bar` を `position: absolute` に変更。グラブ中（`.video-box.grabbed` は
`position: relative`）は映像の上部バーとして重畳表示され、通常レイアウトを押し下げない。
バーはマウスを上方向 200px 分動かすと表示され、100px 下方向へ戻すと自動的に非表示になる。

### 4. フルスクリーン × ポインターロックの状態整合

- `intentionalExitRef` により、意図的なフルスクリーン解除と外部解除（Esc 等）を区別し、二重解放を防止
- `enterFullscreen()` が失敗した場合 `releaseGrab("フルスクリーン化失敗")` でグラブを安全に解除
- ポインターロック喪失を監視し、自動再取得。1.5 秒後に復旧しなければ `releaseGrab("ポインターロック復旧失敗")`
- `pointerdown` ごとにロック消失を検知して再取得

### 5. 実機確認用ファイルロガー（マネージャー追加要望）

`apps/desktop/src/main/logger.ts` を新規追加。

- 保存先: `userData/logs/kvm-YYYY-MM-DD.log`（JST 日付、1 行 1 イベント）
- 記録内容: フルスクリーン遷移・ポインターロック・グラブ状態の変化・接続/切断を時刻付きで記録
- IPC `log-write` / `log-path-get` によりレンダラー側イベントも記録
- サニタイズ: 制御文字除去・1 行 4000 字切り出し（トークン等の秘密情報は出さない）
- 書き込みエラーは握り潰してメインプロセスを止めない
- ログ保存先は設定パネルと README（OS 別パス一覧）に表示

## テスト

- `logger.test.ts` 新規追加（サニタイズ・日付・パス・空行スキップの 4 ケース）

## テストゲート

```sh
docker compose run --rm gate
```

**結果**: ✅ 成功

- TypeScript 型チェック・テスト・ビルド: desktop 65/65 テスト（11 スイート）パス
- シェル構文チェック（shellcheck）: パス
- Python テスト: 90 tests OK

## 変更ファイル

- `apps/desktop/src/main/logger.ts` — 実機確認用ファイルロガー（新規）
- `apps/desktop/src/main/logger.test.ts` — ロガーのテスト（新規）
- `apps/desktop/src/main/main.ts` — ロガー統合・メニューバー非表示・IPC 追加
- `apps/desktop/src/main/preload.ts` — `logWrite` / `getLogPath` 公開
- `apps/desktop/src/renderer/index.tsx` — フルスクリーン/ポインターロック状態整合・ログ記録・ログパス表示
- `apps/desktop/src/renderer/index.html` — フルスクリーン CSS
- `apps/desktop/src/renderer/types.ts` — API 型拡張
- `apps/desktop/package.json` — バージョン更新
- `README.md` — ログ保存先とトラブルシューティング追記

## 実機確認チェックリスト

- [ ] グラブ時にフルスクリーン化され、映像がアスペクト比維持のまま全画面表示される
- [ ] フルスクリーン時にメニューバーが消えている
- [ ] 操作ボタンが映像上部のオーバーレイバーとして表示され、レイアウトを押し下げない
- [ ] マウス操作中もフルスクリーンとポインターロックが維持される
- [ ] 解除/再グラブ後に状態が不整合にならない
- [ ] ウィンドウ表示に戻したときレイアウトが崩れない
- [ ] `userData/logs/` にイベントが時刻付きで記録され、画面（設定パネル）と README に場所が記載されている
