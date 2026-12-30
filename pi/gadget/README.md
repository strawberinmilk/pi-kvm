# pi/gadget

Pi Zero 2WのUSB GadgetをHID（キーボード＋相対座標マウス）として構成するスクリプトと、systemd / Avahi 用の設定ファイル。

## ファイル

- `setup_hid.sh`: configfsでHIDゴジェットを構成する（冪等の start / stop / status）
- `pi-kvm-gadget.service`: ゴジェット構成をdaemonより先に実行するsystemd unit
- `pi-kvm.service.avahi`: mDNS（`_pi-kvm._tcp`）で発見させるAvahiサービス定義
- `99-pi-kvm.rules`: `/dev/hidg*` の権限をまとめるudevルール

## setup_hid.sh

```sh
setup_hid.sh start   # ゴジェットを構成してバインド（冪等）
setup_hid.sh stop    # バインドを解除して構成を破棄（冪等）
setup_hid.sh status  # 現状を表示
```

- 対象UDC: dwc2が作るUDCを `/sys/class/udc` から自動検出する
  （実機名はモデルごとに異なる。例: Pi Zero 2 W では `3f980000.usb`。
  `microb` 固定ではない）。複数検出時・上書きは環境変数 `PI_KVM_UDC`。
- VID/PIDは汎用値（`0x0525` / `0x4750`）を使い、実在メーカーを騙さない。
- bus-powered前提で `MaxPower 500` mAを宣言する。
- 構成するのはHIDの2インターフェースのみ。ストレージ・ネットワーク・シリアル等は作らない。

### 出力デバイス

- `/dev/hidg0`: 8バイトreportのbootキーボード。usage/logical maximumを `0xFF` まで広げ、JIS配列のキーも通る。
- `/dev/hidg1`: 6バイトreportの相対座標マウス。X/Yは移動量（signed 16ビット、`-32767..32767`）、ボタン5つ、ホイール付き。
  絶対座標方式は廃止（デスクトップ側と同時更新のため後方互換なし）。

## テストゲート

`shellcheck` による静的チェックをテストゲートに含めている。
実機（Pi Zero 2W）での確認は `docs/pi-setup.md` のチェックリストを参照。
