# pi/daemon

Python標準ライブラリのみで動くKVMデーモンのスキャフォールド。

- `pi_kvm/protocol.py`: メイン機アプリ（packages/protocol）と共通の入力イベントをパースする
- `tests/`: 標準ライブラリの unittest によるテスト

依存パッケージは持たない（issue #2の制約: Python標準ライブラリのみ）。
