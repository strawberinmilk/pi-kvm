"""KVMデーモンのエントリポイント（issue #4）。

使い方:
    python3 -m pi_kvm --config pi_kvm.conf

- 設定はJSONファイル1つ（pi_kvm.conf.example 参照）。
- SIGTERM / SIGINT で受け付けを停止し、全キー／全ボタンを離すレポートを
  書いてから終了する（突然の電源断を想定するため、ファイルへの書き出しはしない）。
- ログは標準出力へのみ出す。
"""

from __future__ import annotations

import argparse
import logging
import signal
import sys

from .config import Config, ConfigError, load_config
from .server import KvmServer


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="KVMデーモン（TCPサーバ）")
    parser.add_argument(
        "--config",
        required=True,
        help="設定ファイル（JSON）のパス",
    )
    parser.add_argument(
        "--debug",
        action="store_true",
        help="DEBUGログも出す（HIDレポートの受信・書き込み記録。issue #39の切り分け用）",
    )
    args = parser.parse_args(argv)

    # ログは標準出力へ（ファイルには一切書かない）。
    # --debug時はHIDレポートの受信記録など細かなログも出す（issue #39）。
    logging.basicConfig(
        stream=sys.stdout,
        level=logging.DEBUG if args.debug else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    try:
        config = load_config(args.config)
    except ConfigError as exc:
        logging.getLogger("pi_kvm").error("設定を読み込めません: %s", exc)
        return 1

    server = KvmServer(config)  # bind先は config.host（既定 0.0.0.0。issue #29）

    def _on_signal(signum: int, frame: object) -> None:
        logging.getLogger("pi_kvm").info("シグナル %s を受けたため停止します", signum)
        server.stop()

    for signum in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(signum, _on_signal)
        except OSError:
            # 一部のプラットフォーム・スレッド制約では設定できない
            pass

    try:
        server.run()
    except OSError as exc:
        logging.getLogger("pi_kvm").error("サーバを起動できません: %s", exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())