"""KVMデーモンのTCPサーバ（issue #4）。

Python標準ライブラリのみで動く。メイン機アプリ（packages/protocol）とは
pi_kvm/protocol.py のバイナリフレームプロトコルでやり取りする。

動作:
- 既定ポート8765で待ち受け（設定で変更可）。同時接続は1つだけで、
  接続中の状態で新しい接続が入ったらERRORフレームを送って拒否する。
- 送信元IPの許可リストを設定できる（空なら全許可）。
- 接続後、auth_timeout秒（既定5秒）以内にHELLO（トークン）が届かないと切断。
  トークンは定数時間比較（hmac.compare_digest）。一致でHELLO_OK、
  不一致ならERRORを送って切断。認証前のKBD/MOUSE_RELもERRORで切断。
- 認証が通ると、UDC状態ファイルを読み、
  その内容（UTF-8文字列）をSTATUSフレームのpayloadとして送る。
  udc_state_path が空または読めない場合は /sys/class/udc を自動検出する
  （実機のUDC名はボードごとに違うため、設定ファイルに固定名を書くと
  食い違う。issue #29）。
- heartbeat: クライアントから一定時間（HEARTBEAT_TIMEOUT）データが途絶えると、
  全キー／全ボタンを離すHIDレポートを送る（接続は維持）。
  途絶検知時間はメイン機アプリのPING送信間隔（既定5秒）より十分に長くする。
  短すぎるとキー入力中に途絶と誤認して全離しし、キーが入力されない
  （issue #35）。
- RELEASE_ALLフレーム受信、クライアント切断、サーバ停止（SIGTERM）しても
  同様に全離しレポートを書く。
- /dev/hidg0（キーボード）と /dev/hidg1（相対マウス）へnonblockingに書き、
  混雑時（EAGAIN）はマウスレポートを破棄する（pi_kvm.hidg参照）。
- ログは標準出力へのみ出す。ファイルには一切書き込まない
  （突然の電源断に耐えるため）。
"""

from __future__ import annotations

import glob
import hmac
import logging
import socket
import threading

from . import protocol
from .config import Config, is_allowed_ip
from .hidg import ReportWriter

logger = logging.getLogger("pi_kvm.server")

# heartbeatの猶予（秒）。この時間データが来ないと全離しする。
#
# メイン機アプリは入力がない間もPINGを5秒間隔（packages/protocol側の
# DEFAULT_HEARTBEAT_INTERVAL_MS = 5000）で送るため、この値は5秒より
# 明確に長くする必要がある。以前は1.0秒で、キー入力の合間（1秒以上
# 無入力）のたびに全離しが起きて、キーが対象PCに届いていなかった
# （issue #35）。10秒（PINGの2周分）を設ける。
HEARTBEAT_TIMEOUT = 10.0

# 全離しHIDレポート（modifier=0・usage全0 / buttons=0・座標0・ホイール0）
RELEASE_ALL_KBD_PAYLOAD = bytes(8)
RELEASE_ALL_MOUSE_PAYLOAD = bytes(6)

ERROR_CONNECTION_BUSY = "他のクライアントが接続中です"


class KvmServer:
    """単一接続のKVM TCPサーバ。"""

    def __init__(self, config: Config, host: str | None = None) -> None:
        # host は既定で config.host を使う（既定 0.0.0.0 でLANから listen 可、issue #29）。
        # 引数 host はテスト等のための明示指定。
        self._config = config
        self._host = host if host is not None else config.host
        self._stop_event = threading.Event()
        self._server_socket: socket.socket | None = None
        self._bound_port: int | None = None
        self._active_lock = threading.Lock()
        self._active: tuple[str, ...] | None = None
        self._kbd_writer = ReportWriter(config.hidg_kbd, "キーボード(/dev/hidg0相当)")
        self._mouse_writer = ReportWriter(config.hidg_mouse, "マウス(/dev/hidg1相当)")

    # --- 公開API ---

    @property
    def port(self) -> int | None:
        """バインド済みポート（run実行前・停止後はNone）。テストの待ち合わせに使う。"""
        return self._bound_port

    def stop(self) -> None:
        """受け付けを停止させる（SIGTERMハンドラから呼ぶ）。"""
        self._stop_event.set()
        if self._server_socket is not None:
            # acceptを阻塞させないために閉じる
            try:
                self._server_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def run(self) -> None:
        """待ち受けを開始し、停止するまで繰り返す。"""
        # 実機の切り分け（issue #39）のため、どのHIDデバイスを使うのか
        # 起動時に必ずログへ出す。gadgetのfunctions作成順と
        # /dev/hidg0・hidg1の対応がdaemon設定と一致しているか
        # （journalctlや標準出力）で確認できるようにする。
        logger.info("キーボードHIDデバイス: %s", self._config.hidg_kbd)
        logger.info("マウスHIDデバイス: %s", self._config.hidg_mouse)
        # hidgを開けなかった場合は切り分けのため目立つログを残す
        # （開けないまま全離し／レポート書き込みが失敗し続ける）。
        if not self._kbd_writer.open():
            logger.warning("キーボードHIDデバイスを開けませんでした。キー入力は対象PCに届きません")
        if not self._mouse_writer.open():
            logger.warning("マウスHIDデバイスを開けませんでした。マウス入力は対象PCに届きません")
        server_socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server_socket.bind((self._host, self._config.port))
        server_socket.listen(2)
        server_socket.settimeout(1.0)  # stop_eventの監視用にタイムアウトを挟む
        self._server_socket = server_socket
        self._bound_port = server_socket.getsockname()[1]
        try:
            while not self._stop_event.is_set():
                try:
                    conn, addr = server_socket.accept()
                except socket.timeout:
                    continue
                except OSError:
                    if self._stop_event.is_set():
                        break
                    raise
                threading.Thread(
                    target=self._handle_connection,
                    args=(conn, addr),
                    daemon=True,
                ).start()
        finally:
            # 停止時はまず全離し、その後にhidgを閉じる（書き込みを生き残させる）
            self.release_all()
            self._close_writers()
            server_socket.close()
            self._server_socket = None

    def release_all(self) -> None:
        """全キー／全ボタンを離すHIDレポートをデバイスへ書く。失敗してもログのみ。"""
        self._kbd_writer.write(RELEASE_ALL_KBD_PAYLOAD)
        self._mouse_writer.write(RELEASE_ALL_MOUSE_PAYLOAD)

    def _close_writers(self) -> None:
        self._kbd_writer.close()
        self._mouse_writer.close()

    # --- 接続処理 ---

    def _handle_connection(self, conn: socket.socket, addr: tuple[str, ...]) -> None:
        """1接続のライフサイクル全体（拒否判定→認証→フレーム処理→全離し）。"""
        # 送信元IPの許可リスト（空なら全許可）
        if not is_allowed_ip(addr, self._config.allowed_ips):
            logger.info("許可リストにない送信元からの接続を拒否しました: %s", addr[0])
            conn.close()
            return
        # 同時接続は1つだけ。接続中ならERRORを送って拒否する。
        with self._active_lock:
            if self._active is not None:
                self._send_frame_quietly(conn, protocol.encode_error_frame(ERROR_CONNECTION_BUSY))
                conn.close()
                return
            self._active = addr
        try:
            self._serve_client(conn, addr)
        except OSError:
            pass
        finally:
            self._active = None
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            conn.close()
            # 切断したら全離しする（failsafe）
            self.release_all()

    def _serve_client(self, conn: socket.socket, addr: tuple[str, ...]) -> None:
        """認証後のフレーム処理ループ。heartbeat途絶・切断・不正フレームをさばく。"""
        if not self._authenticate(conn):
            return
        decoder = protocol.StreamDecoder()
        guard = protocol.AuthGuard()
        guard.mark_hello_ok()
        conn.settimeout(HEARTBEAT_TIMEOUT)
        while not self._stop_event.is_set():
            try:
                chunk = conn.recv(65536)
            except socket.timeout:
                # HEARTBEAT_TIMEOUT秒データが来たら全離し（接続は維持する）
                logger.info("heartbeat途絶（%0.1f秒無データ）のため全離ししました: %s", HEARTBEAT_TIMEOUT, addr[0])
                self.release_all()
                continue
            if not chunk:
                # クライアントが切断した
                logger.info("クライアント切断を検知しました: %s", addr[0])
                return
            try:
                frames = decoder.feed(chunk)
            except protocol.ProtocolError as exc:
                logger.info("不正フレームを検知しました: %s", exc)
                self._send_frame_quietly(conn, protocol.encode_error_frame(str(exc)))
                return
            for frame in frames:
                try:
                    self._handle_frame(conn, frame, guard)
                except protocol.ProtocolError as exc:
                    logger.info("プロトコル違反を検知しました: %s", exc)
                    self._send_frame_quietly(conn, protocol.encode_error_frame(str(exc)))
                    return

    def _authenticate(self, conn: socket.socket) -> bool:
        """
        HELLO（トークン）をauth_timeout秒以内に待つ。
        成功時 HELLO_OK と STATUS（UDC状態）を送って True、失敗時は切断して False。
        """
        conn.settimeout(self._config.auth_timeout)
        try:
            chunk = conn.recv(65536)
        except socket.timeout:
            logger.info("認証タイムアウトのため切断しました")
            return False
        except OSError:
            return False
        if not chunk:
            return False
        try:
            frames = protocol.StreamDecoder().feed(chunk)
        except protocol.ProtocolError as exc:
            logger.info("認証時に不正フレームを検知しました: %s", exc)
            self._send_frame_quietly(conn, protocol.encode_error_frame(str(exc)))
            return False
        if not frames or frames[0].type != protocol.MessageType.HELLO:
            self._send_frame_quietly(conn, protocol.encode_error_frame("HELLOフレームを先頭に送ってください"))
            return False
        # 定数時間比較でトークンを照合する
        token = protocol.decode_hello(frames[0])
        if not hmac.compare_digest(token.encode("utf-8"), self._config.token.encode("utf-8")):
            logger.info("トークンが一致しないため切断しました")
            self._send_frame_quietly(conn, protocol.encode_error_frame("認証に失敗しました"))
            return False
        self._send_frame_quietly(conn, protocol.encode_hello_ok_frame())
        self._send_status(conn)
        return True

    def _resolve_udc_state_path(self) -> str | None:
        """UDC状態ファイルのパスを決める。設定値があればそれ、なければ自動検出（issue #29）。

        実機のUDC名はボードごとに違う（例: Pi Zero 2 W は 3f980000.usb）ため、
        設定ファイルに固定名を書くと食い違う。空・読めない場合は
        /sys/class/udc/<udc名>/state を1つだけ見つかればそれを使う。
        """
        configured = self._config.udc_state_path
        if configured:
            try:
                with open(configured, "r", encoding="utf-8"):
                    pass
                return configured
            except OSError as exc:
                logger.warning("udc_state_pathが読めません: %s（%s）。自動検出します", configured, exc)
        matches = sorted(glob.glob("/sys/class/udc/*/state"))
        if len(matches) == 1:
            return matches[0]
        logger.info("UDC状態ファイルを自動検出できませんでした（候補 %d 個）。STATUS通知をスキップします", len(matches))
        return None

    def _send_status(self, conn: socket.socket) -> None:
        """UDC状態ファイルを読み、STATUSフレームとして送る。読めなければスキップ。"""
        path = self._resolve_udc_state_path()
        if path is None:
            return
        try:
            with open(path, "r", encoding="utf-8") as f:
                state = f.read().strip()
        except OSError as exc:
            logger.warning("UDC状態ファイルを読めません: %s（%s）", path, exc)
            return
        self._send_frame_quietly(conn, protocol.encode_frame(protocol.MessageType.STATUS, state.encode("utf-8")))

    def _handle_frame(
        self, conn: socket.socket, frame: protocol.Frame, guard: protocol.AuthGuard
    ) -> None:
        """認証済みクライアントから受け取ったフレームを処理する。"""
        guard.assert_hid_allowed(frame)
        type_ = frame.type
        if type_ == protocol.MessageType.PING:
            self._send_frame_quietly(conn, protocol.encode_pong_frame())
        elif type_ == protocol.MessageType.KBD:
            report = protocol.decode_kbd(frame)
            # 実機の切り分け（issue #39）: フレームを受け取れたことと
            # エンコード結果をDEBUGログに残す（--debug時に出力される）。
            # トークンは含めない（HIDレポートのみを記録する）。
            payload = protocol.encode_kbd_payload(report)
            logger.debug(
                "KBDフレーム受信: modifier=0x%02x usages=%s payload=%s",
                report.modifier,
                [hex(u) for u in report.usages],
                protocol.to_hex(payload),
            )
            # 書き込みに失敗しても例外にしないが、切り分けのためログは残す
            if not self._kbd_writer.write(payload):
                logger.warning("キーボードレポートの書き込みに失敗しました: %r", report)
        elif type_ == protocol.MessageType.MOUSE_REL:
            report = protocol.decode_mouse_rel(frame)
            # 実機の切り分け（issue #39）: 同上（トークンは含めない）。
            payload = protocol.encode_mouse_payload(report)
            logger.debug(
                "MOUSE_RELフレーム受信: buttons=0x%02x dx=%d dy=%d wheel=%d payload=%s",
                report.buttons,
                report.dx,
                report.dy,
                report.wheel,
                protocol.to_hex(payload),
            )
            # デバイスが混雑して書けなければ破棄する（古いレポートを溜め込まない）
            if not self._mouse_writer.write(payload):
                logger.debug("マウスレポートの書き込みを破棄しました（device混雑）")
        elif type_ == protocol.MessageType.RELEASE_ALL:
            self.release_all()
        else:
            raise protocol.ProtocolError(f"クライアントから受け取れないフレーム種別です: 0x{type_:02x}")

    def _send_frame_quietly(self, conn: socket.socket, data: bytes) -> None:
        """フレーム送信。失敗しても例外にしない（切断処理の途中のため）。"""
        try:
            conn.sendall(data)
        except OSError:
            pass