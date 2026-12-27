# pi-kvm / pi（Raspberry Pi Zero 2W側）

Python標準ライブラリのみで動くKVM側の実装を置く。

- `daemon/`: メイン機から送られてきた入力イベントを受けて、USB HIDゴジェットとして HIDレポートとしてOSに流すデーモン
- `gadget/`: USB HIDゴジェットの構成などを行うシェルスクリプト

詳細は親issue #1を参照。
