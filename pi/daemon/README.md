# pi/daemon

Python標準ライブラリのみで動くKVMデーモンのスキャフォールド。

- `pi_kvm/protocol.py`: TCPストリーム上のバイナリフレームを符号化／復号する
  - フレーム形式: `[version u8][type u8][length u16 BE][payload]`（payload上限1024バイト）
  - メイン機アプリ（packages/protocol）と同じゴールデンベクタ（`packages/protocol/testdata/golden_vectors.json`）を共有し、同じバイト列になることをテストする
- `tests/`: 標準ライブラリの unittest によるテスト

依存パッケージは持たない（issue #2の制約: Python標準ライブラリのみ）。