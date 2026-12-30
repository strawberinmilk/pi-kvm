# 実機受け入れチェックリスト

pi-kvmの実機受け入れ確認項目。セットアップ手順は
[`docs/pi-setup.md`](pi-setup.md)、運用解説は [`../README.md`](../README.md) を参照。

確認はすべて**実機**（Raspberry Pi Zero 2W・メイン機・操作対象PC）で行う。
各項目を確認したら `[x]` に変更し、PR本文にチェックリストを貼り付けること。

## 前提

- [ ] Pi Zero 2WにRaspberry Pi OS Lite（64bit）をインストール済み
- [ ] dwc2 overlayが有効（`config.txt` の `dtoverlay=dwc2`、`cmdline.txt` の `modules-load=dwc2`）
- [ ] `sudo sh pi/install.sh` を実行済み
- [ ] `/etc/pi-kvm.conf` の `token` が `openssl rand -hex 32` で生成した実トークンに書き換えてある（プレースホルダのままではない）

## Pi側

- [ ] `ls /sys/class/udc/` でUDCが列挙される
      （実機名はモデルごとに異なる。Pi Zero 2 W の例: `3f980000.usb`）
- [ ] `sudo /usr/local/lib/pi-kvm/setup_hid.sh status` で
      `/dev/hidg0`（キーボード）と `/dev/hidg1`（マウス）がroot所有で存在する
- [ ] `systemctl status pi-kvm-gadget.service` と `pi-kvm.service` が
      いずれも正常終了（failedになっていない）
- [ ] daemonのログにトークン認証成功の記録がある
      （`journalctl -u pi-kvm`）

## 操作対象PC側（HID列挙）

- [ ] USB接続後、操作対象PCに **HID（キーボード・マウス）のみ**が列挙される
      - Linux: `lsusb -t` で hidgen ドライバのインターフェースのみ
      - Windows: デバイスマネージャーで「HID」カテゴリにのみ出現し、
        ディスクドライブ／シリアルポート／ネットワークアダプタが増えない
- [ ] その他デバイス（ストレージ・シリアル・NIC等）が**増えない**

## キーボード入力

- [ ] 英数字・記号・Enter・Backspace・Tab・矢印キーがターゲットPCで動作する
- [ ] 修飾キー（Shift / Ctrl / Alt / Cmd(Windowsキー)）が正しく組み合わさる
- [ ] **JIS固有のキー**が動作する: 半角/全角・ひらがな・カナ・変換・無変換
      （日本語入力 ON で「か」「な」などが変換されること）
- [ ] 大文字入力でShiftが離されない（押しっぱなしにならない）

## マウス入力（相対座標＋ポインターロック）

- [ ] 入力掴み始めでポインターロックがかかり、メイン機のローカルカーソルが
      固定・非表示になる（FPSゲームのように動かない）
- [ ] 掴み始めでフルスクリーンになる
- [ ] マウス移動が移動量（相対座標）でターゲットPCに届く
      （ターゲットPC側のカーソルだけが動き、メイン機のカーソルは動かない）
- [ ] 縦方向・横方向の移動量が揃っている（片方向だけ妙に敏感でない）
- [ ] 左・右クリックが動作する
- [ ] ホイールスクロールが動作する

## 掴む／離すモード（アプリ側）

- [ ] 入力掴み中に別のアプリのウィンドウに移動（非アクティブ化）すると
      **すべてのキー・ボタンが離される**（入力キーの残留がない）
- [ ] 離した状態でターゲットPC側でキーが押しっぱなしにならない
- [ ] 解除ショートカット（既定: Ctrl+Alt+Shift+Esc）で掴みを離すと
      フルスクリーンとポインターロックが解除され、ローカルカーソルが戻る
- [ ] 解除時にも全キー・ボタンが解放される（フェイルセーフ）

## 接続・切断・再接続

- [ ] アプリでホスト（mDNS名またはIP）とトークンを入力して接続できる
- [ ] 接続状態がアプリの表示に反映される（STATUS表示）
- [ ] Pi側のdaemonを再起動（`sudo systemctl restart pi-kvm`）すると
      アプリが自動再接続する（指数バックオフで再接続試行）
- [ ] 切断時にもターゲットPC側のキー・ボタンが離されっぱなしにならない
- [ ] WiFi切断→復旧後に自動復帰する

## メイン機（映像）

- [ ] メイン機のカメラ映像が操作対象の映像としてアプリに表示される
- [ ] カメラ切断時にエラーが適切に表示され、再接続で復旧する

## 配布物（Windows）

- [ ] GitHub Actions の `pi-kvm-windows-dist` artifact をダウンロードできる
- [ ] zipを展開すると `electron.exe` に加え `ffmpeg.dll` 等のElectronランタイム
      （DLL・`resources/`・`locales/`）がzip直下に揃っている
- [ ] zip内にアプリ本体（`resources/app/package.json` と
      `resources/app/dist/`）が入っている
- [ ] 展開後、`resources/app/` への変更なしに `electron.exe` を
      ダブルクリックするだけでpi-kvmアプリが起動する
      （DLL欠落＝issue #31、Electron初期画面の表示＝issue #33が
      再発していないこと）
- [ ] 接続設定・トークン保存（safeStorage）が起動をまたいで維持される
      （`settings.json` に平文でトークンが書かれていないこと）