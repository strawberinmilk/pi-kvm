"""フレームプロトコル（packages/protocol と共通）のPythonテスト。

TypeScript実装と同一のフィクスチャ（packages/protocol/testdata/golden_vectors.json）を
読み込み、同じバイト列になることを検証する。
"""

import json
import unittest
from pathlib import Path

from pi_kvm.protocol import (
    AuthGuard,
    Frame,
    KbdReport,
    MouseReport,
    MessageType,
    ProtocolError,
    StreamDecoder,
    decode_frame,
    decode_kbd,
    decode_mouse_rel,
    encode_frame,
    encode_hello_frame,
    encode_kbd_frame,
    encode_mouse_rel_frame,
)

GOLDEN_VECTORS_PATH = (
    Path(__file__).resolve().parents[3] / "packages" / "protocol" / "testdata" / "golden_vectors.json"
)
GOLDEN_VECTORS = json.loads(GOLDEN_VECTORS_PATH.read_text(encoding="utf-8"))


class GoldenVectorTest(unittest.TestCase):
    def test_encode_matches_golden_frame_hex(self):
        for vector in GOLDEN_VECTORS["vectors"]:
            frame = decode_frame(bytes.fromhex(vector["frame_hex"]))
            self.assertEqual(
                encode_frame(frame.type, frame.payload).hex(),
                vector["frame_hex"],
                f"golden vector {vector['name']} の再エンコードが一致しない",
            )

    def test_decode_matches_golden_payload(self):
        for vector in GOLDEN_VECTORS["vectors"]:
            frame = decode_frame(bytes.fromhex(vector["frame_hex"]))
            self.assertEqual(frame.type, vector["type"])
            self.assertEqual(frame.payload.hex(), vector["payload_hex"])

    def test_kbd_golden_report_fields(self):
        frame = decode_frame(bytes.fromhex(GOLDEN_VECTORS["vectors"][2]["frame_hex"]))
        report = decode_kbd(frame)
        self.assertEqual(report.modifier, 0x02)
        self.assertEqual(report.usages, [4, 5, 6])

    def test_mouse_rel_golden_report_fields(self):
        frame = decode_frame(bytes.fromhex(GOLDEN_VECTORS["vectors"][3]["frame_hex"]))
        report = decode_mouse_rel(frame)
        self.assertEqual(report.buttons, 0x03)  # 左＋右
        self.assertEqual(report.dx, 1000)
        self.assertEqual(report.dy, 2000)
        self.assertEqual(report.wheel, -1)

    def test_encode_helpers_match_golden(self):
        self.assertEqual(
            encode_hello_frame("dummy-token").hex(),
            GOLDEN_VECTORS["vectors"][0]["frame_hex"],
        )
        self.assertEqual(
            encode_kbd_frame(KbdReport(modifier=2, usages=[4, 5, 6])).hex(),
            GOLDEN_VECTORS["vectors"][2]["frame_hex"],
        )
        self.assertEqual(
            encode_mouse_rel_frame(MouseReport(buttons=3, dx=1000, dy=2000, wheel=-1)).hex(),
            GOLDEN_VECTORS["vectors"][3]["frame_hex"],
        )


class EncodeDecodeTest(unittest.TestCase):
    def test_kbd_roundtrip(self):
        frame = decode_frame(encode_kbd_frame(KbdReport(modifier=0x02, usages=[0x04, 0x05, 0x06])))
        report = decode_kbd(frame)
        self.assertEqual(report.modifier, 0x02)
        self.assertEqual(report.usages, [0x04, 0x05, 0x06])

    def test_mouse_rel_roundtrip(self):
        frame = decode_frame(
            encode_mouse_rel_frame(MouseReport(buttons=0x01, dx=100, dy=200, wheel=1))
        )
        report = decode_mouse_rel(frame)
        self.assertEqual(report.buttons, 0x01)
        self.assertEqual(report.dx, 100)
        self.assertEqual(report.dy, 200)
        self.assertEqual(report.wheel, 1)

    def test_oversize_payload_rejected(self):
        with self.assertRaises(ProtocolError):
            encode_frame(MessageType.ERROR, b"x" * 1025)

    def test_mouse_deltas_out_of_range(self):
        with self.assertRaises(ProtocolError):
            encode_mouse_rel_frame(MouseReport(buttons=0, dx=32768, dy=0))
        with self.assertRaises(ProtocolError):
            encode_mouse_rel_frame(MouseReport(buttons=0, dx=0, dy=-32768))
        with self.assertRaises(ProtocolError):
            encode_mouse_rel_frame(MouseReport(buttons=0, dx=0, dy=0, wheel=128))

    def test_usage_too_long(self):
        with self.assertRaises(ProtocolError):
            encode_kbd_frame(KbdReport(modifier=0, usages=[1, 2, 3, 4, 5, 6, 7]))

    def test_unknown_type_rejected_on_encode(self):
        with self.assertRaises(ProtocolError):
            encode_frame(0x63, b"")


class MalformedFrameTest(unittest.TestCase):
    def test_declared_length_beyond_max(self):
        # length=0x0500=1280 で上限超過
        data = bytes([0x01, 0x03, 0x05, 0x00]) + b"01234"
        with self.assertRaises(ProtocolError):
            decode_frame(data)

    def test_unknown_type_rejected(self):
        data = bytes([0x01, 0x63, 0x00, 0x00])
        with self.assertRaises(ProtocolError):
            decode_frame(data)

    def test_wrong_version_rejected(self):
        data = bytes([0x02, 0x01, 0x00, 0x00])
        with self.assertRaises(ProtocolError):
            decode_frame(data)

    def test_truncated_frame(self):
        # ヘッダの途中で切れたストリーム
        with self.assertRaises(ProtocolError):
            decode_frame(bytes([0x01, 0x01, 0x00]))
        # 宣言どおりのペイロードが来ていないストリーム
        with self.assertRaises(ProtocolError):
            decode_frame(bytes([0x01, MessageType.KBD, 0x00, 0x08, 0x02]))

    def test_bad_report_lengths(self):
        # KBDレポートは8バイトでなければならない
        with self.assertRaises(ProtocolError):
            decode_kbd(decode_frame(bytes([0x01, MessageType.KBD, 0x00, 0x07, 1, 0, 0, 0, 0, 0, 0, 0])))
        # MOUSE_RELレポートは6バイトでなければならない
        with self.assertRaises(ProtocolError):
            decode_mouse_rel(
                decode_frame(bytes([0x01, MessageType.MOUSE_REL, 0x00, 0x05, 0x00, 0x01, 0x02, 0x03]))
            )


class StreamDecoderTest(unittest.TestCase):
    def test_byte_by_byte_feed(self):
        hello = bytes.fromhex(GOLDEN_VECTORS["vectors"][0]["frame_hex"])
        decoder = StreamDecoder()
        for byte in hello[:-1]:
            self.assertEqual(decoder.feed(bytes([byte])), [])
        frames = decoder.feed(bytes([hello[-1]]))
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0].type, MessageType.HELLO)
        self.assertEqual(decoder.feed(b""), [])

    def test_partial_frames_buffered(self):
        ping = bytes.fromhex(GOLDEN_VECTORS["vectors"][4]["frame_hex"])
        # フレーム境界をまたぐ連続供給
        decoder = StreamDecoder()
        frames = []
        for i in range(0, len(ping), 2):
            frames.extend(decoder.feed(ping[i : i + 2]))
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0].type, MessageType.PING)

    def test_multiple_frames_in_one_chunk(self):
        kbd = bytes.fromhex(GOLDEN_VECTORS["vectors"][2]["frame_hex"])
        mouse = bytes.fromhex(GOLDEN_VECTORS["vectors"][3]["frame_hex"])
        decoder = StreamDecoder()
        frames = decoder.feed(kbd + mouse)
        self.assertEqual(len(frames), 2)
        self.assertEqual(frames[0].type, MessageType.KBD)
        self.assertEqual(frames[1].type, MessageType.MOUSE_REL)

    def test_corrupt_stream_rejected(self):
        decoder = StreamDecoder()
        with self.assertRaises(ProtocolError):
            decoder.feed(bytes([0x01, 0x63, 0x00, 0x00]))


class AuthGuardTest(unittest.TestCase):
    def test_hid_before_auth_rejected(self):
        guard = AuthGuard()
        self.assertFalse(guard.is_authenticated)
        with self.assertRaises(ProtocolError):
            guard.assert_hid_allowed(Frame(type=MessageType.KBD, payload=bytes(8)))
        with self.assertRaises(ProtocolError):
            guard.assert_hid_allowed(Frame(type=MessageType.MOUSE_REL, payload=bytes(6)))

    def test_non_hid_frames_ok(self):
        guard = AuthGuard()
        guard.assert_hid_allowed(Frame(type=MessageType.HELLO, payload=b"t"))
        guard.assert_hid_allowed(Frame(type=MessageType.PING, payload=b""))
        guard.assert_hid_allowed(Frame(type=MessageType.ERROR, payload=b"ng"))

    def test_auth_flow(self):
        guard = AuthGuard()
        guard.mark_hello_ok()
        self.assertTrue(guard.is_authenticated)
        guard.assert_hid_allowed(Frame(type=MessageType.KBD, payload=bytes(8)))


if __name__ == "__main__":
    unittest.main()