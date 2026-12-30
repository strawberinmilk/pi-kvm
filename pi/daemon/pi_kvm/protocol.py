"""KVMメイン機アプリ（packages/protocol）と共通のバイナリフレームプロトコル（issue #3）。

フレーム形式: [version u8][type u8][length u16 BE][payload]
- versionは PROTOCOL_VERSION（現行は1）
- lengthはpayloadのバイト数（上限1024バイト）

TypeScript実装（packages/protocol/src/index.ts）と対になる実装で、
共通のゴールデンベクタ（packages/protocol/testdata/golden_vectors.json）
を使い同じバイト列になることをテストする。Python標準ライブラリのみを使う。
"""

from __future__ import annotations

from dataclasses import dataclass, field

PROTOCOL_VERSION = 1
HEADER_LENGTH = 4
MAX_PAYLOAD_LENGTH = 1024
KBD_REPORT_LENGTH = 8
MOUSE_REPORT_LENGTH = 6


class MessageType:
    """フレーム種別。"""

    HELLO = 0x01
    HELLO_OK = 0x02
    KBD = 0x03
    MOUSE_REL = 0x04
    PING = 0x05
    PONG = 0x06
    RELEASE_ALL = 0x07
    STATUS = 0x08
    ERROR = 0x09


class MouseButton:
    """マウスレポートのボタンbitmask。"""

    LEFT = 0x01
    RIGHT = 0x02
    MIDDLE = 0x04
    BACK = 0x08
    FORWARD = 0x10


_KNOWN_TYPES = frozenset(
    {
        MessageType.HELLO,
        MessageType.HELLO_OK,
        MessageType.KBD,
        MessageType.MOUSE_REL,
        MessageType.PING,
        MessageType.PONG,
        MessageType.RELEASE_ALL,
        MessageType.STATUS,
        MessageType.ERROR,
    }
)


class ProtocolError(ValueError):
    """プロトコルに違反するデータを受けたときの例外。"""


@dataclass(frozen=True)
class Frame:
    """デコード済みの1フレーム。"""

    type: int
    payload: bytes


@dataclass(frozen=True)
class KbdReport:
    """キーボードHIDレポート（8バイト）。"""

    modifier: int  # modifierビットフィールド（LeftCtrl=0x01, LeftShift=0x02, ...）
    usages: list[int] = field(default_factory=list)  # 最大6つのHID usageコード


@dataclass(frozen=True)
class MouseReport:
    """相対座標マウスHIDレポート（6バイト）。"""

    buttons: int  # ボタンbitmask（MouseButton参照）
    dx: int  # X方向の移動量（-32767..32767）
    dy: int  # Y方向の移動量（-32767..32767）
    wheel: int = 0  # ホイール量（int8）


def to_hex(data: bytes) -> str:
    """バイト列をhex文字列へ変換する（デバッグ用・テスト用）。"""
    return data.hex()


def from_hex(hex_str: str) -> bytes:
    """hex文字列をバイト列へ変換する。"""
    return bytes.fromhex(hex_str)


def _check_known_type(type_: int) -> None:
    if type_ not in _KNOWN_TYPES:
        raise ProtocolError(f"未知のフレーム種別です: 0x{type_:02x}")


def encode_frame(type_: int, payload: bytes) -> bytes:
    """フレームをエンコードする（header + payload）。"""
    _check_known_type(type_)
    if len(payload) > MAX_PAYLOAD_LENGTH:
        raise ProtocolError(
            f"payloadが上限({MAX_PAYLOAD_LENGTH}バイト)を超えています: {len(payload)}バイト"
        )
    return bytes([PROTOCOL_VERSION, type_, (len(payload) >> 8) & 0xFF, len(payload) & 0xFF]) + payload


def _validate_header(header: bytes) -> tuple[int, int, int]:
    """ヘッダ4バイトを検証し、(type, length)を返す。不正なら ProtocolError。"""
    version = header[0]
    type_ = header[1]
    length = int.from_bytes(header[2:4], "big")
    if version != PROTOCOL_VERSION:
        raise ProtocolError(f"サポート外のバージョンです: {version}")
    if length > MAX_PAYLOAD_LENGTH:
        raise ProtocolError(f"payload長が上限を超えています: {length}")
    _check_known_type(type_)
    return type_, length


def decode_frame(data: bytes) -> Frame:
    """完全な1フレームをデコードする。不正なら ProtocolError。"""
    if len(data) < HEADER_LENGTH:
        raise ProtocolError("フレームがヘッダ未満です")
    type_, length = _validate_header(data[:HEADER_LENGTH])
    if len(data) < HEADER_LENGTH + length:
        raise ProtocolError("フレームの途中で切れています")
    return Frame(type=type_, payload=data[HEADER_LENGTH : HEADER_LENGTH + length])


class StreamDecoder:
    """TCPストリームからフレームを取り出す増分デコーダ。途中で切れたフレームは内部に保持する。"""

    def __init__(self) -> None:
        self._buffer = b""

    def feed(self, chunk: bytes) -> list[Frame]:
        """
        データを受け取り、完成したフレームのリストを返す。
        不正フレームなら ProtocolError、未完なら配列に含めない。
        """
        self._buffer += chunk
        frames: list[Frame] = []
        offset = 0
        while True:
            if len(self._buffer) - offset < HEADER_LENGTH:
                break
            type_, length = _validate_header(self._buffer[offset : offset + HEADER_LENGTH])
            if len(self._buffer) - offset - HEADER_LENGTH < length:
                break
            payload = self._buffer[offset + HEADER_LENGTH : offset + HEADER_LENGTH + length]
            frames.append(Frame(type=type_, payload=payload))
            offset += HEADER_LENGTH + length
        self._buffer = self._buffer[offset:]
        return frames


class AuthGuard:
    """認証状態の管理。HELLO_OKの確認までHIDフレーム（KBD/MOUSE_REL）を受け付けない。"""

    def __init__(self) -> None:
        self._authenticated = False

    @property
    def is_authenticated(self) -> bool:
        """認証済みかどうか。"""
        return self._authenticated

    def mark_hello_ok(self) -> None:
        """HELLO_OK受信時に呼ぶ。"""
        self._authenticated = True

    def assert_hid_allowed(self, frame: Frame) -> None:
        """受け取るフレームを検査する。未認証でHIDフレームなら ProtocolError。"""
        if frame.type in (MessageType.KBD, MessageType.MOUSE_REL) and not self._authenticated:
            raise ProtocolError("認証前のHIDフレームは受け付けられません")


def encode_hello(token: str) -> Frame:
    """HELLOフレーム（トークン文字列のUTF-8バイト列をpayloadに持つ）。"""
    return Frame(type=MessageType.HELLO, payload=token.encode("utf-8"))


def encode_hello_frame(token: str) -> bytes:
    """HELLOフレームのバイト列。"""
    return encode_frame(MessageType.HELLO, token.encode("utf-8"))


def encode_hello_ok() -> Frame:
    """HELLO_OKフレーム（payloadは空）。"""
    return Frame(type=MessageType.HELLO_OK, payload=b"")


def encode_hello_ok_frame() -> bytes:
    """HELLO_OKフレームのバイト列。"""
    return encode_frame(MessageType.HELLO_OK, b"")


def decode_hello(frame: Frame) -> str:
    """HELLOフレームからトークンを取り出す。"""
    return frame.payload.decode("utf-8")


def encode_ping() -> Frame:
    """PINGフレーム（payloadは空）。"""
    return Frame(type=MessageType.PING, payload=b"")


def encode_ping_frame() -> bytes:
    """PINGフレームのバイト列。"""
    return encode_frame(MessageType.PING, b"")


def encode_pong() -> Frame:
    """PONGフレーム（payloadは空）。"""
    return Frame(type=MessageType.PONG, payload=b"")


def encode_pong_frame() -> bytes:
    """PONGフレームのバイト列。"""
    return encode_frame(MessageType.PONG, b"")


def encode_release_all() -> Frame:
    """RELEASE_ALLフレーム（payloadは空）。"""
    return Frame(type=MessageType.RELEASE_ALL, payload=b"")


def encode_release_all_frame() -> bytes:
    """RELEASE_ALLフレームのバイト列。"""
    return encode_frame(MessageType.RELEASE_ALL, b"")


def encode_error(message: str) -> Frame:
    """ERRORフレーム（メッセージのUTF-8バイト列をpayloadに持つ）。"""
    return Frame(type=MessageType.ERROR, payload=message.encode("utf-8"))


def encode_error_frame(message: str) -> bytes:
    """ERRORフレームのバイト列。"""
    return encode_frame(MessageType.ERROR, message.encode("utf-8"))


def encode_kbd_payload(report: KbdReport) -> bytes:
    """キーボードHIDレポートのpayload（8バイト）をエンコードする。"""
    if not (0 <= report.modifier <= 0xFF):
        raise ProtocolError("modifierが0..255の範囲外です")
    if len(report.usages) > 6:
        raise ProtocolError(f"usageが6個を超えています: {len(report.usages)}個")
    for usage in report.usages:
        if not (0 <= usage <= 0xFF):
            raise ProtocolError("usageが0..255の範囲外です")
    return bytes([report.modifier, 0x00, *report.usages, *([0] * (6 - len(report.usages)))])


def decode_kbd_payload(payload: bytes) -> KbdReport:
    """キーボードHIDレポートのpayloadをデコードする。長さが8でなければ ProtocolError。"""
    if len(payload) != KBD_REPORT_LENGTH:
        raise ProtocolError(f"キーボードレポートが{KBD_REPORT_LENGTH}バイトではありません")
    usages = [b for b in payload[2:] if b != 0]
    return KbdReport(modifier=payload[0], usages=usages)


def encode_kbd(report: KbdReport) -> Frame:
    """KBDフレームをエンコードする。"""
    return Frame(type=MessageType.KBD, payload=encode_kbd_payload(report))


def encode_kbd_frame(report: KbdReport) -> bytes:
    """KBDフレームのバイト列。"""
    return encode_frame(MessageType.KBD, encode_kbd_payload(report))


def decode_kbd(frame: Frame) -> KbdReport:
    """KBDフレームからキーボードHIDレポートを取り出す。"""
    return decode_kbd_payload(frame.payload)


def encode_mouse_payload(report: MouseReport) -> bytes:
    """相対座標マウスHIDレポートのpayload（6バイト）をエンコードする。"""
    if not (-32767 <= report.dx <= 32767):
        raise ProtocolError(f"dxが-32767..32767の範囲外です: {report.dx}")
    if not (-32767 <= report.dy <= 32767):
        raise ProtocolError(f"dyが-32767..32767の範囲外です: {report.dy}")
    if not (0 <= report.buttons <= 0xFF):
        raise ProtocolError("buttonsが0..255の範囲外です")
    if not (-128 <= report.wheel <= 127):
        raise ProtocolError(f"wheelがint8の範囲外です: {report.wheel}")
    return (
        bytes([report.buttons])
        + report.dx.to_bytes(2, "little", signed=True)
        + report.dy.to_bytes(2, "little", signed=True)
        + report.wheel.to_bytes(1, "little", signed=True)
    )


def decode_mouse_payload(payload: bytes) -> MouseReport:
    """相対座標マウスHIDレポートのpayloadをデコードする。長さが6でなければ ProtocolError。"""
    if len(payload) != MOUSE_REPORT_LENGTH:
        raise ProtocolError(f"マウスレポートが{MOUSE_REPORT_LENGTH}バイトではありません")
    return MouseReport(
        buttons=payload[0],
        dx=int.from_bytes(payload[1:3], "little", signed=True),
        dy=int.from_bytes(payload[3:5], "little", signed=True),
        wheel=int.from_bytes(payload[5:6], "little", signed=True),
    )


def encode_mouse_rel(report: MouseReport) -> Frame:
    """MOUSE_RELフレームをエンコードする。"""
    return Frame(type=MessageType.MOUSE_REL, payload=encode_mouse_payload(report))


def encode_mouse_rel_frame(report: MouseReport) -> bytes:
    """MOUSE_RELフレームのバイト列。"""
    return encode_frame(MessageType.MOUSE_REL, encode_mouse_payload(report))


def decode_mouse_rel(frame: Frame) -> MouseReport:
    """MOUSE_RELフレームからマウスHIDレポートを取り出す。"""
    return decode_mouse_payload(frame.payload)