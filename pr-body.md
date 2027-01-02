Closes #63

## 概要

実機での確認（#63 のログ、および #65 で追加した診断ログ）によると、グラブ後
フルスクリーン＋ポインターロック成功直後はマウスが一瞬動くが、その後対象PC側の
マウスが固まる。一方 `pointermove` 件数は少なく、フレーム間隔・イベントループ
遅延ともに正常（=#65 の診断でアプリ内部も Pi 側も固まっていないことを確認済み）。

原因を特定し、`mousemove` 経路で pointermove が（1）ロック対象要素の遷移で
失われること、（2）上部バーの自動表示により `barVisibleRef` フラグが
`onPointerMove` の早期 return を引き金に飲み込まれること、（3）閉じるボタンが
バー表示フラグを更新せず次フレームからイベントを飲み込み続けること、の
3点で入力が実質的に停止していたことを修正した。

## 原因（3点）

### (a) ポインターロックの取得対象がフルスクリーン遷移で剥がれる

従来 `onToggleGrab` は 640x480 の `video-box` 要素に対して先に
`requestPointerLock()` を呼び、その後に `enterFullscreen()` を実行していた。
フルスクリーンへの切り替え（`requestFullscreen`）で DOM ノードの配置が差し替
わると、Chrome は小要素に対して取ったロックを剥がすことがある。`pointerlockchange`
の unlock 側は `barVisibleRef` を戻さないため、以降の pointermove が
`if (barVisibleRef.current) return` で飲み込まれ、一瞬動いて固まる症状になる。

### (b) 上方向 movementY の蓄積でバーが暗黙に表示され、pointermove を飲み込む

`videoBoxOffsetYRef` は上方向 movementY に対して無条件に
`Math.max(-200, ...)` で蓄積し続けていた。フルスクリーン直後に上へ少し動かす
だけでオフセットが −200 に達し、`onPointerMove` が `setBarVisible(true)` を
実行。バー表示フラグの再レンダで `barVisibleRef` が true になり、以降の
pointermove が早期 return で全て飲み込まれる。蓄積をリセットする経路
（ロック取得、バー表示／非表示、グラブ解除）がどこにも無かったため、
バーが一度出るとマウスは固まり続ける。

### (c) 閉じるボタンが `barVisibleRef` を更新しない

閉じるボタンは `setBarVisible(false)` のみを実行し、`barVisibleRef` を
更新していなかった。`barVisibleRef` は次フレームで `visible` を参照して
再設定するため、クリック直後の pointermove が最大1フレーム分
`if (barVisibleRef.current) return` で飲み込まれる。

### 副次: 統計ログの欠片

`mousemove` 統計に zero（movementX/Y とも 0）とバー表示フラグが無かったため、
実機ログで「バー表示による飲み込み」か「movement 値 0」かを実機ログだけで
切り分けできなかった。

## 対策

`apps/desktop/src/renderer/index.tsx` のみ:

1. **(a) ロック対象を `document.body` に固定し、フルスクリーン化を先に行う**
   - `onToggleGrab`: まず `enterFullscreen()` を await してから
     `requestPointerLock()` を呼ぶ（`document.body` をロック対象に固定）。
     フルスクリーン化が失敗した場合はマウスを即復旧し
     `releaseGrab("フルスクリーン化失敗")` として扱う。
   - `onPointerLockChange`: ロック取得時に `videoBoxOffsetYRef` を 0 に
     リセット（バー位置を基準に戻す）。
2. **(b) accumY を「バーを閉じる方向」の movementY だけを減算＋定期リセット**
   - `videoBoxOffsetYRef` の更新を `Math.min(0, accumY + |movementY|)` に
     変更。下方向 movementY は accumY を 0 へ寄せるため、バー位置は上へ少し
     動かすだけで −200 に達しなくなる。
   - ロック取得・バー表示／非表示・グラブ解除で accumY をリセット。
   - movementX/Y とも 0 のイベントは統計に `zero` として数えて早期 return。
3. **(c) `hideTopBar()` を新設**
   - 閉じるボタンから `hideTopBar()` を呼ぶ。`barVisibleRef`・`barVisible`
     state・`videoBoxOffsetYRef` をまとめて更新し、クリック直後から
     pointermove が飲む事なく、バー位置も基準に戻る。
4. **統計ログの拡充**: 1秒ごとの `mousemove` 統計に `zero`（movement 0 だった
   件数）と `bar`（バー表示フラグ）を追加。

## mousemove 経路のブロッキング処理について

#61 導入時の設計（rAF 集約の fire-and-forget、1秒スロットルの非同期ログ）は
維持。`onPointerMove` 自体は同期ブロッキングを含まず、状態更新は
`barVisible` 遷移時のみ（通常操作では発火しない）。

## テストゲート

```sh
docker compose run --rm gate
```

- 結果: ✅ **成功**（ビルド・型チェック・テスト・shellcheck・Python unittest すべてパス）
- 自動テスト: desktop パッケージの既存テスト（メインプロセスの
  connection / mdns / input / logger / diagnostics）が全てパス。
  レンダラー側（`index.tsx`）はテストハーネスが無いため、今回の修正は
  レンダラーのみで自動テストのカバー外。実機確認チェックリストで担保する。

## 変更ファイル

- `apps/desktop/src/renderer/index.tsx`（+77 / −19）

## 実機確認チェックリスト

- [ ] Pi Zero 2W で `setup_hid.sh` を実行し、gadget が `/dev/hidg0` を作成できる（既存動作）
- [ ] グラブ → フルスクリーン → ポインターロック取得成功（`[pointerlock] ロック取得成功`）
- [ ] グラブ中にマウスを動かし続けても固まらず、対象PCへ相対移動が届き続ける
- [ ] 上方向に動かしても上部バーが暗黙に表示されず、`mousemove` 統計が
      `bar=0` のまま維持され、`zero` が爆発しない
- [ ] 上部バーの「閉じる」で入力が即座に復旧する
- [ ] ロック喪失 → クリックで復旧
- [ ] 切断・再接続後も復旧する
