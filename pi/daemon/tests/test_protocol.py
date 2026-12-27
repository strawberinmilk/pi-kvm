"""pi_kvm.protocol のテスト（標準ライブラリのunittestのみ使用）。"""

import unittest

from pi_kvm.protocol import (
    ClickEvent,
    KeyEvent,
    MoveEvent,
    ProtocolError,
    decode_event,
)


class DecodeEventTest(unittest.TestCase):
    def test_move(self):
        self.assertEqual(decode_event('{"v": 1, "type": "move", "dx": 10, "dy": -5}'), MoveEvent(dx=10, dy=-5))

    def test_click(self):
        self.assertEqual(decode_event('{"v": 1, "type": "click", "button": "left"}'), ClickEvent(button="left"))

    def test_key(self):
        self.assertEqual(decode_event('{"v": 1, "type": "key", "key": "a", "pressed": true}'), KeyEvent(key="a", pressed=True))

    def test_unknown_type(self):
        with self.assertRaises(ProtocolError):
            decode_event('{"v": 1, "type": "unknown"}')

    def test_bad_json(self):
        with self.assertRaises(ProtocolError):
            decode_event("not-json")

    def test_wrong_version(self):
        with self.assertRaises(ProtocolError):
            decode_event('{"v": 999, "type": "key", "key": "a", "pressed": true}')


if __name__ == "__main__":
    unittest.main()
