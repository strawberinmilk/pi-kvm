# テストゲート用イメージ。Node.jsとPythonの両方を内包し、
# ホストにNodeやPythonが無くても `docker compose run --rm gate` だけでゲートを回せるようにする。
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 shellcheck \
 && rm -rf /var/lib/apt/lists/*

# Electronバイナリのダウンロードをスキップ（型とスキャフォールドの確認だけで良いため）
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

WORKDIR /work

CMD ["scripts/gate.sh"]
