# docs

pi-kvmプロジェクトのドキュメント置き場。

- 全体像: 親issue #1、土台の構成: issue #2
- ディレクトリ構成:
  - `apps/desktop`: メイン機で動くElectron + React + TypeScriptアプリ
  - `packages/protocol`: アプリとPiデモンの間でのメッセージ定義（TypeScript）
  - `pi/daemon`: Pi Zero 2Wで動くデーモン（Python標準ライブラリのみ）
  - `pi/gadget`: Pi側のUSB HIDゴジェット設定（シェルスクリプト）
- Piのセットアップ手順: `docs/pi-setup.md`（OSインストール・WiFi・read-only root化）
