"""HIDゴジェット書き込み（pi_kvm.hidg）のテスト（issue #4）。

EAGAINの再現にはFIFOを使う: Linuxのパイプ（FIFO含む）のバッファが
満杯になると、nonblocking書き込みは EAGAIN（BlockingIOError）になる。
"""

from __future__ import annotations

import os
import tempfile
import unittest

from pi_kvm.hidg import ReportWriter


class NormalFileTests(unittest.TestCase):
    def test_write_then_read_back(self):
        """通常ファイル（偽hidg）へ書き、読み戻せること。"""
        tmpdir = tempfile.mkdtemp()
        path = os.path.join(tmpdir, "fake-hidg")
        # 実機では存在する/dev/hidg*を模すため、テストでは先にファイルを作る
        open(path, "wb").close()
        writer = ReportWriter(path, "テストデバイス")
        self.assertTrue(writer.open())
        self.assertTrue(writer.write(b"\x02\x00\x04\x00\x00\x00\x00\x00"))
        writer.close()
        with open(path, "rb") as f:
            self.assertEqual(f.read(), b"\x02\x00\x04\x00\x00\x00\x00\x00")

    def test_write_without_open(self):
        """openしていないWriterは書き込み時に失敗（False）を返す。

        黙ってFalseを返すと切り分けが難しくなるため（issue #35）、
        警告ログも残ることを確認する。
        """
        writer = ReportWriter("/dev/null", "テストデバイス")
        with self.assertLogs("pi_kvm.hidg", level="WARNING") as logs:
            self.assertFalse(writer.write(b"abc"))
        self.assertIn("テストデバイス", logs.output[0])

    def test_open_failure(self):
        """開けないパスは open が False。"""
        writer = ReportWriter("/nonexistent-dir/hidg", "テストデバイス")
        self.assertFalse(writer.open())


class EagainTests(unittest.TestCase):
    def test_full_pipe_drops_report(self):
        """
        FIFOのバッファを満杯にしてEAGAINを再現する。
        writeは残りを破棄しFalseを返す（溜め込まない）。
        """
        tmpdir = tempfile.mkdtemp()
        path = os.path.join(tmpdir, "fake-hidg")
        os.mkfifo(path)

        # 読み手側もnonblockingで開く（openのブロックを避けるため）
        read_fd = os.open(path, os.O_RDWR | os.O_NONBLOCK)

        # パイプバッファを満杯にする
        chunk = b"\x01" * 4096
        written = 0
        while True:
            try:
                os.write(read_fd, chunk)
            except BlockingIOError:
                break
            written += len(chunk)

        writer = ReportWriter(path, "テストデバイス")
        self.assertTrue(writer.open())

        # バッファ満杯なので書き込みはEAGAINで失敗し、Falseを返す
        self.assertFalse(writer.write(b"\x02" * 64))

        # 破棄されたことを確認: 読み出すと満杯時以来の新着データはない
        os.close(writer._fd)  # Writer側fdを閉じてから読み出す
        try:
            data = os.read(read_fd, written + 64)
            self.assertLessEqual(len(data), written)
        finally:
            os.close(read_fd)


if __name__ == "__main__":
    unittest.main()