# Raspberry Pi Zero 2W 構築手順（pi-kvm）

Raspberry Pi Zero 2Wをpi-kvmのKVMデバイスとして構築する手順書。
対象OSは **Raspberry Pi OS Lite（64bit）**。

想定する構成:

```
メイン機（KVMアプリ） --WiFi--> Raspberry Pi Zero 2W --USB(OTG)--> 操作対象PC
                                    (daemon)          (HID: キーボード＋マウス)
```

操作対象PCからPi Zero 2Wは**HIDの2インターフェース（キーボード・マウス）のみ**
として列挙される。ストレージ・ネットワーク・シリアル・オーディオ等の
他のUSBデバイスとしては認識されない。

---

## 1. OSのインストール

1. Raspberry Pi OS Lite（64bit）をSDカードに書き込む
   （Raspberry Pi Imager。ホスト名・WiFi設定・SSH有効化はImagerの
   詳細設定で予め設定しておく。WiFiパスワードはImagerの設定のみで、
   **リポジトリには一切書かない**）
2. ブートパーティションの `rootfs` に以下を追記する（`cmdline.txt` を1行編集）:

   ```
   modules-load=dwc2
   ```

   ※ dwc2はUSBゴジェット（gadget）を有効化するoverlay。
   実機（Pi Zero 2 W・Pi OS）では **`modules-load=dwc2` だけで足りた**。
   `g_ether`（Ethernet gadget）を追加するとHIDの2インターフェースのみ
   列挙という要件に反するため追加しない。`g_hiby` というモジュールは
   存在しない（記載例の誤記）。gadget構成時にカーネルが必要モジュールを
   読み込む。

3. `/boot/config.txt` にdwc2 overlayを有効化する（UDCを作るために必要）:

   ```
   dtoverlay=dwc2
   ```

   ※ **`[all]` セクションに書くこと**。既存の `[cm5]` 等のモデル別
   セクション（`dr_mode=host` などを含む）は Pi Zero 2 W には効かない。
   Zero 2 Wにはモデル別セクションは不要で、`[all]` への追記でよい。

4. 起動後、UDCが作られることを確認する:

   ```sh
   ls /sys/class/udc/
   # -> 3f980000.usb （Pi Zero 2 W・Pi OS 実例。モデルごとに名前が異なる）
   ```

   `/sys/class/udc/` が空なら dwc2 overlay が有効になっていない。
   `cmdline.txt` と `config.txt` を確認し、再起動する。

   UDC名はモデルごとに異なるため、pi-kvm側は `microb` などの固定値を
   使わず `/sys/class/udc/` から自動検出する（`setup_hid.sh` と
   `install.sh` の `udc_state_path` 生成）。

## 2. WiFi設定

- Raspberry Pi Imager の設定（推奨）で済ませるか、
  `/etc/wpa_supplicant/wpa_supplicant.conf` を NetworkManager /
  dhcpcd の設定で編集する。
- 実ファイル（`wpa_supplicant.conf` など）は**このリポジトリにコミットしない**。
  秘密情報は手元でのみ管理する。
- アドレスはmDNS（Avahi）で発見するため、静的IPは不要。
  メイン機からの到達確認は `ping` ではなくmDNS名（例:
  `pi-kvm.local`）を推奨（DHCPでIPが変わっても対応できる）。

## 3. pi-kvm本体のインストール

リポジトリを取得し、インストールスクリプトを実行する（冪等。何度実行してもよい）:

```sh
git clone https://github.com/strawberinmilk/pi-kvm.git
cd pi-kvm
sudo sh pi/install.sh
```

インストールで配置されるもの:

| 配置元 | 配置先 |
|---|---|
| `pi/gadget/setup_hid.sh` | `/usr/local/lib/pi-kvm/setup_hid.sh` |
| `pi/daemon/pi_kvm/` | `/usr/local/lib/pi-kvm/daemon/pi_kvm/` |
| `pi/gadget/99-pi-kvm.rules` | `/etc/udev/rules.d/99-pi-kvm.rules` |
| `pi/gadget/pi-kvm.service.avahi` | `/etc/avahi/services/pi-kvm.service` |
| `pi/gadget/pi-kvm-gadget.service` | `/etc/systemd/system/pi-kvm-gadget.service` |
| `pi/daemon/pi-kvm.service` | `/etc/systemd/system/pi-kvm.service` |
| 設定テンプレート | `/etc/pi-kvm.conf`（**既存の設定は上書きしない**） |

### トークンの設定（必須）

`/etc/pi-kvm.conf` は生成直後はプレースホルダのトークンのまま。
必ず変更すること:

```sh
# ランダムトークンを生成
openssl rand -hex 32

# /etc/pi-kvm.conf の "token" を上記の文字列に書き換え
sudo systemctl restart pi-kvm
```

トークンはファイルパーミッション `0600` で設置される。
`token_file` を使う場合はトークン-only のファイルを別管理し、
設定側では `"token_file": "/path/to/token"` を使う。

### systemd の順序

- `pi-kvm-gadget.service`（oneshot）: configfsでHIDゴジェットを構成
- `pi-kvm.service`: daemon起動。`After=` / `Requires=` で
  gadget構成より**後**に起動するよう保証されている。

```sh
sudo systemctl start pi-kvm-gadget.service
sudo systemctl start pi-kvm
systemctl status pi-kvm
```

## 4. 動作確認（操作対象PC側）

操作対象PCにPi Zero 2WをUSB接続し、以下を確認する:

1. **HIDのみが列挙されること**（bluez/usb storage等が混入していないこと）:

   ```sh
   # Linux（操作対象PC側）:
   lsusb -t            # Driver=hidgen のインターフェースのみであること
   ls /sys/bus/usb/devices/*/usb-interface* 2>/dev/null || true
   # Windows: デバイスマネージャーで「HID」カテゴリにのみ出現し、
   # ディスクドライブ／シリアルポート／ネットワークアダプタが増えないこと
   ```

2. `/dev/hidg0`（キーボード）・`/dev/hidg1`（マウス）が
   root所有で存在すること（udevルール `99-pi-kvm.rules`）
3. キーボード入力が届くこと（JISキー: 半角/全角・ひらがな・カナを含む）
4. マウスが相対座標（移動量）で動くこととクリック・ホイールが動くこと
5. daemon切断時に**全キー・ボタンが離される**こと

## 5. read-only root（overlayfs）化（推奨）

突然の電源断を前提に、SDカードの書き込みを最小化する構成。
rootファイルシステムをread-onlyにし、`/etc` などの可変部分のみ
overlayfsで書き込み可能にする。

1. `/boot/cmdline.txt` に追記:

   ```
   rootfstype=ramfs
   ```

   ※ Pi OSのread-only化は `overlayfs` フラグと `root=RAM` 系で
   実装がOSリリースにより異なるため、公式の
   "Raspberry Pi OS read-only rootfs" 手順に従うこと
   （https://www.raspberrypi.com/documentation/computers/raspberry-pi.html#read-only-file-systems ）。

2. overlayの書き込み先を `/etc` のみ（または必要最小限）に限定する。
   pi-kvmの運用ファイル（ログ・状態）はroot書込みの想定がないため、
   daemonが可変ファイルを**書かない**設計になっている。

3. 突然の電源断が起きても、書き込み済みのデータがないため
   ファイルシステムの破損が起きない。次回起動時にOSは同じ状態に戻る。

## 6. トラブルシュート

| 症状 | 原因と対処 |
|---|---|
| `/sys/class/udc/` が空 | dwc2 overlay 未有効化。`config.txt` の `dtoverlay=dwc2`（`[all]` セクション）と `cmdline.txt` の `modules-load=dwc2` を確認 |
| `setup_hid.sh: UDC が見つかりません` | dwc2 overlay 未有効化。上記同上。`/sys/class/udc/` に実機名でエントリがあるのに選ばれない場合は環境変数 `PI_KVM_UDC=<UDC名>` で明示できる |
| `setup_hid.sh: UDCが複数検出されました` | `PI_KVM_UDC=<UDC名>` でどれを使うか明示して再実行 |
| `setup_hid.sh: configfsでゴジェットを構成できません`（`/sys/kernel/config/usb_gadget` が無い） | libcomposite 未ロード。`sudo modprobe libcomposite` で解消する。`setup_hid.sh` はstart時に自身でロードを試みるが、modules-loadに追加したい場合は `/etc/modules-load.d/pi-kvm.conf` に `libcomposite` を書く |
| `status` に「UDC は存在しますが、configfsが利用できません」と出る | libcomposite 未ロードが原因。上記同上 |
| 操作対象PCで何も列挙されない | `systemctl status pi-kvm-gadget.service`。UDCへのバインド失敗を確認 |
| キー入力が届かない | `/dev/hidg*` の権限。`sudo /usr/local/lib/pi-kvm/setup_hid.sh status`、udevルールの reload（`sudo udevadm control --reload`） |
| mDNSで見つからない | `sudo systemctl restart avahi-daemon`。メイン機と同じサブネットであること |