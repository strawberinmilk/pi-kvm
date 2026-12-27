#!/bin/sh
# テストゲート: Docker内でTypeScriptの型チェック・テスト・ビルドとPythonテストを順に実行する。
# どれか1つでも失敗したら全体を失敗させる。
set -eu

# リポジトリルートに移動
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

echo "== TypeScript依存のインストール（frozen lockfile）=="
yarn install --frozen-lockfile

echo "== 型チェック =="
yarn typecheck

echo "== テスト =="
yarn test

echo "== ビルド =="
yarn build

echo "== シェルチェック（pi/gadget とインストールスクリプト）=="
for script in pi/gadget/*.sh pi/install.sh; do
  shellcheck "$script"
done

echo "== Pythonテスト（pi/daemon）=="
python3 -m unittest discover -s pi/daemon/tests -t pi/daemon

echo "== テストゲート: 成功 =="
