"""サーバの統合テスト。

偽のhidg（通常ファイル）を指定し、認証・全離し・単一接続・不正フレームを
標準ライブラリのsocketだけで検証する。実際のHIDやUDCは使わない。
"""
from __future__ import annotations

import ipaddress
import logging
import os
import socket
import tempfile
import threading
import time
import unittest
from dataclasses import replace
from unittest import mock

from pi_kvm import config as config_mod
from pi_kvm import protocol
from pi_kvm import server as server_mod

# 認証タイムアウトを短くしてテストを高速化する（本番は既定5秒）。
AUTH_TIMEOUT = 0.5


class _FrameReader:
    """ソケットからフレームを1つずつ取り出す読み取り側ヘルパー。

    TCPはフレーム境界を保持しないため、サーバが続けて送ったHELLO_OKとSTATUSが
    同じrecvに収まる（結合される）ことがある。呼び出しごとに新しいバッファでは
    続きのフレームを取りこぼしてしまうので、デコーダと未消費のフレームを
    ソケットごとに保持する。
    """

    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock
        self._decoder = protocol.StreamDecoder()
        self._pending: list[protocol.Frame] = []

    def read(self) -> protocol.Frame:
        """次の完全なフレームを返す。切断時はAssertionError。"""
        while True:
            if self._pending:
                return self._pending.pop(0)
            chunk = self._sock.recv(65536)
            if not chunk:
                raise AssertionError("期待するフレーム前に接続が閉じました")
            frames = self._decoder.feed(chunk)
            if not frames:
                continue
            self._pending = frames[1:]
            return frames[0]


class _ServerTestBase(unittest.TestCase):
    """偽hidgファイル付きのサーバ起動・クライアント接続を司る基底クラス。"""

    def setUp(self, allowed_ips: tuple[ipaddress._BaseNetwork, ...] = ()):  # type: ignore[type-arg]
        self._tmpdir = tempfile.TemporaryDirectory()
        self._hidg_kbd = os.path.join(self._tmpdir.name, "kbd.bin")
        self._hidg_mouse = os.path.join(self._tmpdir.name, "mouse.bin")
        self._udc_state = os.path.join(self._tmpdir.name, "udc_state")
        # ReportWriterはO_CREATEで開かないため、テスト側で実ファイルを先に作る。
        for path in (self._hidg_kbd, self._hidg_mouse):
            open(path, "wb").close()
        self._config = config_mod.Config(
            token="secret-token",
            auth_timeout=AUTH_TIMEOUT,
            hidg_kbd=self._hidg_kbd,
            hidg_mouse=self._hidg_mouse,
            udc_state_path=self._udc_state,
            allowed_ips=allowed_ips,
        )
        self._server = server_mod.KvmServer(self._config)
        self._readers: dict[socket.socket, _FrameReader] = {}
        self._thread = threading.Thread(target=self._server.run, daemon=True)
        self._thread.start()
        self._wait_for(lambda: self._server.port is not None)

    def tearDown(self):
        self._server.stop()
        self._thread.join(timeout=5.0)
        self._tmpdir.cleanup()

    # --- ヘルパー ---

    def _wait_for(self, predicate, timeout=3.0, interval=0.02) -> bool:
        """predicateがTrueになるまでpollする。TimeoutErrorで失敗扱い。"""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(interval)
        raise AssertionError("待ち合わせがタイムアウトしました")

    def _connect(self) -> socket.socket:
        return socket.create_connection(("127.0.0.1", self._server.port), timeout=5.0)

    def _recv_frame(self, sock: socket.socket) -> protocol.Frame:
        """フレームが1つ届くまで読む。切断時は例外。

        ソケットごとに読み取り状態を共有し、1回のrecvに詰め込まれた後続
        フレームを捨てない（次の_recv_frame呼び出しで取り出す）。
        """
        reader = self._readers.get(sock)
        if reader is None:
            reader = _FrameReader(sock)
            self._readers[sock] = reader
        return reader.read()

    def _recv_all(self, sock: socket.socket) -> list[protocol.Frame]:
        """切断されるまで読み、デコードできたフレームを全部返す。"""
        sock.settimeout(2.0)
        buf = b""
        decoder = protocol.StreamDecoder()
        frames: list[protocol.Frame] = []
        while True:
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            buf += chunk
            try:
                frames.extend(decoder.feed(buf))
            except protocol.ProtocolError:
                break
        return frames

    def _authenticate(self, sock: socket.socket, token: str = "secret-token") -> list[protocol.Frame]:
        """HELLOを送り、HELLO_OK（＋STATUS）まで受け取る。"""
        sock.sendall(protocol.encode_hello_frame(token))
        ok = self._recv_frame(sock)
        self.assertEqual(ok.type, protocol.MessageType.HELLO_OK)
        return [ok]

    def _read_hidg(self, path: str) -> bytes:
        with open(path, "rb") as f:
            return f.read()

    def _wait_hidg(self, path: str) -> bytes:
        """ファイルに書き込みが始まるまでpollして内容を返す。"""
        self._wait_for(lambda: os.path.getsize(path) > 0)
        return self._read_hidg(path)

    def _assert_release_all(self):
        """両hidgに全離しレポートが書かれていることを確認する。"""
        kbd = self._wait_hidg(self._hidg_kbd)
        mouse = self._wait_hidg(self._hidg_mouse)
        # 追記されるため、全体がゼロバイト（全キー／全ボタン離し）であること。
        self.assertGreater(len(kbd), 0)
        self.assertGreater(len(mouse), 0)
        self.assertEqual(kbd, bytes(len(kbd)))
        self.assertEqual(mouse, bytes(len(mouse)))
        self.assertEqual(len(kbd) % 8, 0)
        self.assertEqual(len(mouse) % 6, 0)


class _RecordHandler(logging.Handler):
    """ログメッセージを内存上に記録しておくハンドラ（実機切り分けログの検証用）。

    server.run()はsetUp内の別スレッドで始まるため、コンテキストマネージャの
    assertLogsでは起動時ログを取りこぼせない。ハンドラを先に仕込んでおく。
    """

    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())

    def joined(self) -> str:
        return "\n".join(self.messages)


class DiagnosticLogTests(_ServerTestBase):
    """実機切り分け用ログの検証（issue #39）。

    - 起動時にキーボード／マウスのHIDデバイスパスをログへ出すこと
      （gadgetのfunctions順序と /dev/hidg0・hidg1 の対応確認用）。
    - KBD／MOUSE_RELフレーム受信時にHIDレポートのエンコード結果をDEBUGログへ
      残すこと。ただし認証トークンはどこにも出さないこと。
    """

    def setUp(self, allowed_ips=()):  # type: ignore[type-arg]
        # ハンドラとloggerのレベルをsuper().setUp()（サーバ起動）の前に仕込む。
        self._logger = logging.getLogger("pi_kvm.server")
        self._handler = _RecordHandler()
        self._old_level = self._logger.level
        self._logger.setLevel(logging.DEBUG)
        self._logger.addHandler(self._handler)
        super().setUp(allowed_ips=allowed_ips)

    def tearDown(self):
        super().tearDown()
        self._logger.removeHandler(self._handler)
        self._logger.setLevel(self._old_level)

    def test_startup_logs_hid_device_paths(self):
        # 起動時に設定済みパスがそのままログされること。
        self.assertIn(self._hidg_kbd, self._handler.joined())
        self.assertIn(self._hidg_mouse, self._handler.joined())

    def test_kbd_frame_receipt_is_logged(self):
        sock = self._connect()
        self._authenticate(sock)
        report = protocol.KbdReport(modifier=0x02, usages=[4])
        sock.sendall(protocol.encode_kbd_frame(report))
        # 受信ログ（payloadのhex）が出力されるまでpollする。
        self._wait_for(lambda: protocol.to_hex(protocol.encode_kbd_payload(report)) in self._handler.joined())
        # 認証トークンはログへ出さない。
        self.assertNotIn("secret-token", self._handler.joined())
        sock.close()

    def test_mouse_frame_receipt_is_logged(self):
        sock = self._connect()
        self._authenticate(sock)
        report = protocol.MouseReport(buttons=0x01, dx=100, dy=200)
        sock.sendall(protocol.encode_mouse_rel_frame(report))
        self._wait_for(lambda: protocol.to_hex(protocol.encode_mouse_payload(report)) in self._handler.joined())
        self.assertNotIn("secret-token", self._handler.joined())
        sock.close()


class AuthTests(_ServerTestBase):
    """認証：正しいトークン／誤トークン／タイムアウト／認証後のHELLO再送。"""

    def test_correct_token_gets_hello_ok_and_status(self):
        # UDC状態ファイルを書いておき、認証後にSTATUSが返ることを確認する。
        with open(self._udc_state, "w", encoding="utf-8") as f:
            f.write("configured\n")
        sock = self._connect()
        self.assertEqual(self._authenticate(sock), [protocol.Frame(
            type=protocol.MessageType.HELLO_OK, payload=b"")])
        status = self._recv_frame(sock)
        self.assertEqual(status.type, protocol.MessageType.STATUS)
        self.assertEqual(status.payload, b"configured")
        sock.close()

    def test_wrong_token_gets_error(self):
        sock = self._connect()
        sock.sendall(protocol.encode_hello_frame("wrong-token"))
        frame = self._recv_frame(sock)
        self.assertEqual(frame.type, protocol.MessageType.ERROR)
        self.assertIn("認証", frame.payload.decode("utf-8"))
        sock.close()

    def test_auth_timeout_disconnects(self):
        # HELLOを送らない。auth_timeout後にサーバ側から切断される。
        sock = self._connect()
        self.assertEqual(sock.recv(65536), b"")
        sock.close()

    def test_hello_resent_after_auth_is_error(self):
        # 認証済み接続でHELLOを再送するとERRORを返して切断される。
        sock = self._connect()
        self._authenticate(sock)
        sock.sendall(protocol.encode_hello_frame("secret-token"))
        frames = self._recv_all(sock)
        self.assertTrue(any(f.type == protocol.MessageType.ERROR for f in frames))


class InputFrameTests(_ServerTestBase):
    """KBD／MOUSE_REL／PINGフレームと不正フレームの処理。"""

    def test_kbd_frame_written_to_hidg(self):
        sock = self._connect()
        self._authenticate(sock)
        report = protocol.KbdReport(modifier=0x02, usages=[4])
        sock.sendall(protocol.encode_kbd_frame(report))
        data = self._wait_hidg(self._hidg_kbd)
        # 届いたキーボードレポートがペイロードそのまま書かれている。
        self.assertTrue(data.startswith(protocol.encode_kbd_payload(report)))
        sock.close()

    def test_mouse_frame_written_to_hidg(self):
        sock = self._connect()
        self._authenticate(sock)
        report = protocol.MouseReport(buttons=0x01, dx=100, dy=200)
        sock.sendall(protocol.encode_mouse_rel_frame(report))
        data = self._wait_hidg(self._hidg_mouse)
        self.assertTrue(data.startswith(protocol.encode_mouse_payload(report)))
        sock.close()

    def test_ping_pong(self):
        sock = self._connect()
        self._authenticate(sock)
        sock.sendall(protocol.encode_ping_frame())
        frame = self._recv_frame(sock)
        self.assertEqual(frame.type, protocol.MessageType.PONG)
        sock.close()

    def test_invalid_frame_type_gets_error_and_disconnect(self):
        # 存在しないフレーム種別（0xFF）はERRORで答えて切断する。
        sock = self._connect()
        self._authenticate(sock)
        bad = bytes([protocol.PROTOCOL_VERSION, 0xFF, 0x00, 0x00])
        sock.sendall(bad)
        frames = self._recv_all(sock)
        self.assertTrue(any(f.type == protocol.MessageType.ERROR for f in frames))


class SingleConnectionTests(_ServerTestBase):
    """同時接続は1つだけ。2つ目はERRORで拒否される。"""

    def test_second_connection_rejected(self):
        client1 = self._connect()
        # HELLO_OKを受け取ってからclient2をつなぐ（サーバ側でactive確定）。
        self._authenticate(client1)
        client2 = self._connect()
        frames = self._recv_all(client2)
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0].type, protocol.MessageType.ERROR)
        self.assertEqual(frames[0].payload.decode("utf-8"), server_mod.ERROR_CONNECTION_BUSY)
        client2.close()
        client1.close()


class FailsafeTests(_ServerTestBase):
    """heartbeat途絶・切断・RELEASE_ALL・stop()で全離しされる。"""

    def test_release_all_frame(self):
        sock = self._connect()
        self._authenticate(sock)
        sock.sendall(protocol.encode_release_all_frame())
        self._assert_release_all()
        sock.close()

    def test_release_all_on_disconnect(self):
        sock = self._connect()
        self._authenticate(sock)
        # クライアントが切断したら全離しレポートが書かれる。
        sock.close()
        self._assert_release_all()

    def test_release_all_on_heartbeat_timeout_and_connection_survives(self):
        # heartbeatが途絶えても接続は維持され、PINGには返事をする。
        # 本番のHEARTBEAT_TIMEOUT（10秒）だと遅くなるため、短く差し替えて検証する。
        with mock.patch.object(server_mod, "HEARTBEAT_TIMEOUT", 0.4):
            sock = self._connect()
            self._authenticate(sock)
            time.sleep(0.9)
            self._assert_release_all()
            # 接続はまだ生きている。
            sock.sendall(protocol.encode_ping_frame())
            frame = self._recv_frame(sock)
            self.assertEqual(frame.type, protocol.MessageType.PONG)
            sock.close()

    def test_ping_within_timeout_prevents_release_all(self):
        """
        issue #35の回帰テスト。
        以前はHEARTBEAT_TIMEOUTが1.0秒で、キー入力の合間（1秒以上無入力）
        ごとに全離しが起きて、キーが対象PCに届いていなかった。
        タイムアウト内にPINGが届いていれば全離しされないことを検証する。
        """
        with mock.patch.object(server_mod, "HEARTBEAT_TIMEOUT", 0.4):
            sock = self._connect()
            self._authenticate(sock)
            report = protocol.KbdReport(modifier=0x02, usages=[4])
            sock.sendall(protocol.encode_kbd_frame(report))
            # タイムアウト（0.4秒）より長い間、0.15秒間隔でPINGを送り続ける。
            deadline = time.monotonic() + 1.2
            while time.monotonic() < deadline:
                time.sleep(0.15)
                sock.sendall(protocol.encode_ping_frame())
                pong = self._recv_frame(sock)
                self.assertEqual(pong.type, protocol.MessageType.PONG)
            # キーボード hidg にはKBDレポートだけが書き込まれていること。
            # 全離しのゼロレポートが混入していないことを確認する。
            data = self._read_hidg(self._hidg_kbd)
            self.assertEqual(data, protocol.encode_kbd_payload(report))
            # マウス側にも全離しが書かれていないこと。
            self.assertEqual(self._read_hidg(self._hidg_mouse), b"")
            sock.close()

    def test_stop_releases_all_keys(self):
        # stop()（SIGTERM相当）でも全離しレポートが書かれる。
        sock = self._connect()
        self._authenticate(sock)
        self._server.stop()
        self._thread.join(timeout=5.0)
        self._assert_release_all()
        sock.close()


class HeartbeatConfigTests(unittest.TestCase):
    """heartbeat設定の回帰ガード（issue #35）。"""

    def test_heartbeat_timeout_exceeds_client_ping_interval(self):
        # メイン機アプリはPINGを5秒間隔で送る。HEARTBEAT_TIMEOUTが
        # これ以下だとキー入力の合間を途絶と誤認して全離しし、
        # キーボード入力が対象PCに届かなくなる（issue #35）。
        self.assertGreater(server_mod.HEARTBEAT_TIMEOUT, 5.0)


class HostBindingTests(unittest.TestCase):
    """listen先ホスト: config.host が既定、host引数で明示上書き（issue #29）。"""

    def _run_server(self, cfg, host=None):
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        kbd = os.path.join(tmpdir.name, "kbd.bin")
        mouse = os.path.join(tmpdir.name, "mouse.bin")
        for path in (kbd, mouse):
            open(path, "wb").close()
        cfg = replace(cfg, hidg_kbd=kbd, hidg_mouse=mouse)
        server = server_mod.KvmServer(cfg, host=host)
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5.0)
        self.addCleanup(server.stop)
        deadline = time.monotonic() + 3.0
        while server.port is None and time.monotonic() < deadline:
            time.sleep(0.02)
        return server

    def _make_config(self, **kwargs):
        return config_mod.Config(token="secret-token", auth_timeout=AUTH_TIMEOUT, **kwargs)

    def test_explicit_host_overrides_config(self):
        cfg = self._make_config(udc_state_path="/nonexistent/udc_state")
        server = self._run_server(cfg, host="127.0.0.1")
        self.assertEqual(server._server_socket.getsockname()[0], "127.0.0.1")

    def test_default_host_from_config_is_used(self):
        # config.host 既定（0.0.0.0）で listen できること（issue #29 のLAN接続）。
        cfg = self._make_config(udc_state_path="/nonexistent/udc_state")
        self.assertEqual(cfg.host, config_mod.DEFAULT_HOST)
        server = self._run_server(cfg)
        self.assertEqual(server._server_socket.getsockname()[0], config_mod.DEFAULT_HOST)


class UdcAutoDetectTests(unittest.TestCase):
    """UDC状態パスの解決: 設定値优先・自動検出・候補0/複数（issue #29）。"""

    def _make_config(self, **kwargs):
        return config_mod.Config(token="secret-token", auth_timeout=AUTH_TIMEOUT, **kwargs)

    def test_configured_path_is_preferred(self):
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        path = os.path.join(tmpdir.name, "udc_state")
        open(path, "w").close()
        cfg = self._make_config(
            hidg_kbd=os.path.join(tmpdir.name, "kbd.bin"),
            hidg_mouse=os.path.join(tmpdir.name, "mouse.bin"),
            udc_state_path=path,
        )
        server = server_mod.KvmServer(cfg)
        self.assertEqual(server._resolve_udc_state_path(), path)

    def test_empty_path_autodetects_single_udc(self):
        # 空設定なら /sys/class/udc/*/state が1つだけ見つかればそれを使う。
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        cfg = self._make_config(
            hidg_kbd=os.path.join(tmpdir.name, "kbd.bin"),
            hidg_mouse=os.path.join(tmpdir.name, "mouse.bin"),
            udc_state_path="",
        )
        server = server_mod.KvmServer(cfg)
        with mock.patch.object(server_mod.glob, "glob", return_value=["/fake/udc/state"]):
            self.assertEqual(server._resolve_udc_state_path(), "/fake/udc/state")

    def test_unreadable_configured_path_falls_back_to_autodetect(self):
        # 設定済みでも読めなければ警告して自動検出にフォールバックする。
        cfg = self._make_config(
            hidg_kbd="/nonexistent/kbd.bin",
            hidg_mouse="/nonexistent/mouse.bin",
            udc_state_path="/nonexistent/udc_state",
        )
        server = server_mod.KvmServer(cfg)
        with mock.patch.object(server_mod.glob, "glob", return_value=["/fake/udc/state"]):
            self.assertEqual(server._resolve_udc_state_path(), "/fake/udc/state")

    def test_no_or_multiple_udc_candidates_returns_none(self):
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        cfg = self._make_config(
            hidg_kbd=os.path.join(tmpdir.name, "kbd.bin"),
            hidg_mouse=os.path.join(tmpdir.name, "mouse.bin"),
            udc_state_path="",
        )
        server = server_mod.KvmServer(cfg)
        with mock.patch.object(server_mod.glob, "glob", return_value=[]):
            self.assertIsNone(server._resolve_udc_state_path())
        with mock.patch.object(server_mod.glob, "glob", return_value=["/a", "/b"]):
            self.assertIsNone(server._resolve_udc_state_path())


class AllowedIpTests(unittest.TestCase):
    """送信元IPの許可リスト（空なら全許可、外れは黙って切断）。"""

    def _run_with_config(self, allowed_ips):
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        kbd = os.path.join(tmpdir.name, "kbd.bin")
        mouse = os.path.join(tmpdir.name, "mouse.bin")
        for path in (kbd, mouse):
            open(path, "wb").close()
        cfg = config_mod.Config(
            token="secret-token",
            auth_timeout=AUTH_TIMEOUT,
            hidg_kbd=kbd,
            hidg_mouse=mouse,
            allowed_ips=allowed_ips,
        )
        server = server_mod.KvmServer(cfg)
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        # 後から登録したクリーンアップが先に動く（LIFO）ので、stop→joinの順になる。
        # joinにタイムアウトを付けないとサーバが止まらずテストが永久ハングする。
        self.addCleanup(thread.join, 5.0)
        self.addCleanup(server.stop)
        deadline = time.monotonic() + 3.0
        while server.port is None and time.monotonic() < deadline:
            time.sleep(0.02)
        return server

    def test_ip_allowed(self):
        server = self._run_with_config((ipaddress.ip_network("127.0.0.0/8"),))
        sock = socket.create_connection(("127.0.0.1", server.port), timeout=5.0)
        sock.sendall(protocol.encode_hello_frame("secret-token"))
        decoder = protocol.StreamDecoder()
        while True:
            chunk = sock.recv(65536)
            frames = decoder.feed(chunk)
            if frames:
                break
        self.assertEqual(frames[0].type, protocol.MessageType.HELLO_OK)
        sock.close()

    def test_ip_not_allowed_silently_closed(self):
        # 127.0.0.1は203.0.113.0/24に属さない。フレームは返らず切断される。
        server = self._run_with_config((ipaddress.ip_network("203.0.113.0/24"),))
        sock = socket.create_connection(("127.0.0.1", server.port), timeout=5.0)
        sock.settimeout(3.0)
        self.assertEqual(sock.recv(65536), b"")
        sock.close()


if __name__ == "__main__":
    unittest.main()