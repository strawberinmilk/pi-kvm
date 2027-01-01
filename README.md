# pi-kvm

Raspberry Pi Zero 2W をUSB HID（キーボード＋相対座標マウス）として見せかけ、
メイン機のElectronアプリ経由で別のPC（操作対象）を遠隔操作するKVM。
映像はメイン機のカメラ映像として取得する。

## 構成

```
操作対象PC  ←──USB HID────  Raspberry Pi Zero 2W  ←──WiFi(TCP)────  メイン機
（ターゲット）              （gadget + daemon）                     （Electronアプリ）
キーボード入力・            pi-kvm-gadget.service                   ・アプリUI・接続管理
相対座標マウス入力          pi-kvm.service（daemon）                 ・トークン認証（safeStorage）
が列挙される                /etc/pi-kvm.conf（token, port）          ・mDNS探索 or 手入力
                メイン機のカメラ → 操作対象の映像として表示
```

- Pi は操作対象PCに対して **HID（キーボード・マウス）のみ**として列挙される
- アプリとPiデーモンはトークン認証付きの独自TCPプロトコルで通信
  （メッセージ定義: `packages/protocol`）
- 詳細な設計は親issue #1を参照

## 必要もの

| 機器 | 用途 |
|---|---|
| Raspberry Pi Zero 2W（USB OTG対応） | HIDゴジェット + daemon |
| メイン機のPC | Electronアプリ + カメラ |
| 操作対象PC | KVM操作の対象 |
| WiFiネットワーク | メイン機とPiを結ぶ（同一サブネット） |

## Pi側のセットアップ

詳細は [`docs/pi-setup.md`](docs/pi-setup.md) を参照。要点:

1. Raspberry Pi OS Lite（64bit）をインストールし、dwc2 overlayを有効化
   （`cmdline.txt` に `modules-load=dwc2`、`config.txt` に `dtoverlay=dwc2`）
2. WiFiを接続（パスワード等の秘密情報はリポジトリに含めない）
3. リポジトリを取得してインストールスクリプトを実行:

   ```sh
   git clone https://github.com/strawberinmilk/pi-kvm.git
   cd pi-kvm
   sudo sh pi/install.sh
   ```

4. **トークンの設定（必須）**:

   ```sh
   openssl rand -hex 32
   # /etc/pi-kvm.conf の "token" を上記の文字列に書き換える
   sudo nano /etc/pi-kvm.conf
   sudo systemctl restart pi-kvm
   ```

   `/etc/pi-kvm.conf` は `0600` で作成され、既存の設定は
   インストールを再実行しても上書きされない。

5. 操作対象PCにUSB接続し、HID（キーボード・マウス）のみが列挙されることを確認
   （`setup_hid.sh status` で `/dev/hidg0` / `/dev/hidg1` の生成を確認）

## Electron側のセットアップ（Windows）

### 配布物から実行する（推奨）

1. GitHub Actions の **Windows build** ワークフロー
   （`.github/workflows/windows-build.yml`）の成果物
   **`pi-kvm-windows-dist`** をダウンロードする
   - `main`へのpush・Pull Request・`workflow_dispatch`（手動実行）で生成される
   - コード署名は行っていないため、SmartScreen警告が出ることがある
2. zipを任意のフォルダに展開する（Electronランタイム一式
   （`electron.exe`・`ffmpeg.dll` 等のDLL・`resources/`・`locales/`）が
   zip直下にあり、アプリ本体は `resources/app/` に配置されている）
3. `electron.exe` をダブルクリックするだけでアプリが起動する
   （アプリ本体は `resources/app/` にあり、Electronが
   `electron.exe` の隣から自動で見つける）

### ソースからビルドする

Node.js 22 と yarn が必要（ゲートはDockerで動くため、
ホストで直接yarnを動かさない運用も可）:

```sh
yarn install --frozen-lockfile
yarn build
```

## 接続設定（アプリ上でのトークン入力）

アプリを起動すると接続設定画面が表示される:

- **ホスト**: PiのmDNS名（例: `pi-kvm.local`）またはIPアドレス
- **ポート**: 既定 8765（`/etc/pi-kvm.conf` の `port` と一致させる）
- **トークン**: Pi側 `/etc/pi-kvm.conf` の `token` と同じ文字列

トークンはOSの安全なストレージ（safeStorage）で暗号化して
アプリのユーザーデータディレクトリの `settings.json` に保存される。
平文では保存されない。ホストを空（`""`）にすると自動接続しない。

## 実機確認用ログ（#59）

Electron側のログをファイルに出力する。フルスクリーン遷移・ポインターロック・
グラブ状態の変化・接続/切断を時刻付きで記録し、実機確認時に共有できる。
トークン等の秘密情報は記録しない。

- 保存先: `userData/logs/kvm-YYYY-MM-DD.log`（アプリの設定パネルにもパスを表示する）
  - Windows: `%APPDATA%/kvm-desktop/logs/`
  - macOS: `~/Library/Application Support/kvm-desktop/logs/`
  - Linux: `~/.config/kvm-desktop/logs/`

## トラブルシューティング

| 症状 | 対処 |
|---|---|
| WiFiでつながらない | **2.4GHzのWiFiに接続すること**（5GHz専用APには接続しない）。メイン機とPiが同一サブネットであること |
| mDNS（`*.local`）で見つからない | **WindowsはAvahi（`avahi-browse`）を持たないため、アプリのmDNS自動探索は効かない**。ホスト欄に手動でIPアドレスまたはmDNS名を入力する。Pi側は `sudo systemctl restart avahi-daemon` で復旧できることがある |
| 同一WiFiなのにTCP接続できない | ルータの**AP分離（クライアント分離 / AP isolation）**が原因の可能性。WiFi設定でAP分離を無効にするか、有線/LANで結ぶ |
| 操作対象PCでHIDが列挙されない | Pi側で `sudo /usr/local/lib/pi-kvm/setup_hid.sh status`。`/sys/class/udc/` が空ならdwc2 overlay未有効 |
| 接続は成功するが入力が届かない | `/dev/hidg0` / `/dev/hidg1` の存在と権限を確認。トークン不一致だとデーモンが切断する（アプリの接続状態表示を確認） |
| 入力キーが離されずに残る | アプリのウィンドウ非アクティブ化・切断時に全入力が自動で離される設計。それでも残る場合はPiのdaemonを再起動（`sudo systemctl restart pi-kvm`） |
| フルスクリーンでも映像が左上小表示のまま | `video-box` が `:fullscreen` 時に映像が `100vw/100vh` になるCSSが当たっているか。実機確認用ログに `enter-fullscreen` が記録されているか確認 |
| 実機確認用ログの場所 | 設定パネルの「実機確認用ログ」表示、または `userData/logs/kvm-YYYY-MM-DD.log`（Windows: `%APPDATA%/kvm-desktop/logs/`）|

## 実機受け入れチェックリスト

[`docs/acceptance.md`](docs/acceptance.md) を参照。

## テストゲート

リポジトリルートで以下を実行する（Dockerのみで完結）:

```sh
docker compose run --rm gate
```

TypeScriptの型チェック・テスト・ビルド、シェル構文チェック（shellcheck）、
Pythonテスト（pi/daemon）を含む。
