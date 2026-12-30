"""HIDゴジェットデバイス（/dev/hidg0, /dev/hidg1）へのnonblocking書き込み（issue #4）。

要点:
- デバイスは O_NONBLOCK で開き、os.write でHIDレポートを書く。
- デバイスが受けきれない（EAGAIN / BlockingIOError）ときはそのレポートを破棄する。
  古いレポートを溜め込まないため、再試行も内部バッファも持たない。
- パスは設定で差し替え可能なので、テストでは通常ファイルやFIFOを使う。
"""

from __future__ import annotations

import errno
import logging
import os

logger = logging.getLogger("pi_kvm.hidg")


class ReportWriter:
    """HIDゴジェットデバイスへのnonblockingなレポート書き込み。"""

    def __init__(self, path: str, name: str) -> None:
        self._path = path
        self._name = name
        self._fd: int | None = None

    def open(self) -> bool:
        """デバイスを開く。開けなければ False（呼び出し側は全離し不能としてログする）。"""
        try:
            self._fd = os.open(self._path, os.O_WRONLY | os.O_NONBLOCK)
            return True
        except OSError as exc:
            logger.warning("%s（%s）を開けませんでした: %s", self._name, self._path, exc)
            return False

    def write(self, data: bytes) -> bool:
        """
        レポート1つを書き込む。書き終えたら True。
        デバイスが混雑していてEAGAINなら残りを破棄して False を返す（溜め込まない）。
        """
        if self._fd is None:
            # 開けていない（開けなかった）まま書くことはあり得ない。
            # 呼び出し側がopen()の失敗ログを出していないと切り分けが
            # 難しくなるため、ここにも目印のログを残す（issue #35）。
            logger.warning("%sが未開封のためレポート%dバイトを破棄しました", self._name, len(data))
            return False
        view = memoryview(data)
        while len(view) > 0:
            try:
                written = os.write(self._fd, view)
                view = view[written:]
            except BlockingIOError:
                # デバイスが受けきれない。古いレポートを溜め込まず破棄する。
                logger.warning(
                    "%sへの書き込みが混雑（EAGAIN）のため%dバイトを破棄しました",
                    self._name,
                    len(view),
                )
                return False
            except OSError as exc:
                logger.warning("%sへの書き込みに失敗しました: %s", self._name, exc)
                return False
        return True

    def close(self) -> None:
        """デバイスを閉じる。"""
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None