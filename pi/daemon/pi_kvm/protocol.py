"""メイン機アプリ（packages/protocol）から送られてくる入力イベントのパース。

packages/protocol の encodeEvent と対になる実装。Python標準ライブラリのみを使う。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Literal

PROTOCOL_VERSION = 1


class ProtocolError(ValueError):
    """プロトコルに違反するメッセージを受けたときの例外。"""


@dataclass(frozen=True)
class MoveEvent:
    type: Literal["move"] = "move"
    dx: int = 0
    dy: int = 0


@dataclass(frozen=True)
class ClickEvent:
    type: Literal["click"] = "click"
    button: Literal["left", "right", "middle"] = "left"


@dataclass(frozen=True)
class KeyEvent:
    type: Literal["key"] = "key"
    key: str = ""
    pressed: bool = False


InputEvent = MoveEvent | ClickEvent | KeyEvent


def decode_event(raw: str) -> InputEvent:
    """JSONメッセージを検証して入力イベントに変換する。不正なら ProtocolError。"""
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as e:
        raise ProtocolError(f"不正なJSONです: {e}") from e

    if not isinstance(parsed, dict):
        raise ProtocolError("不正なメッセージ: オブジェクトではありません")
    if parsed.get("v") != PROTOCOL_VERSION:
        raise ProtocolError(f"サポート外のバージョンです: {parsed.get('v')!r}")

    event_type = parsed.get("type")
    if event_type == "move":
        dx, dy = parsed.get("dx"), parsed.get("dy")
        if not isinstance(dx, int) or not isinstance(dy, int):
            raise ProtocolError("moveイベントのdx/dyが整数ではありません")
        return MoveEvent(dx=dx, dy=dy)
    if event_type == "click":
        button = parsed.get("button")
        if button not in ("left", "right", "middle"):
            raise ProtocolError("clickイベントのbuttonが不正です")
        return ClickEvent(button=button)
    if event_type == "key":
        key, pressed = parsed.get("key"), parsed.get("pressed")
        if not isinstance(key, str) or not isinstance(pressed, bool):
            raise ProtocolError("keyイベントのkey/pressedが不正です")
        return KeyEvent(key=key, pressed=pressed)
    raise ProtocolError(f"未知のイベント種別です: {event_type!r}")
