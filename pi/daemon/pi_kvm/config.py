"""KVMデーモンの設定読み込み（issue #4）。

設定はJSONファイル1つで扱う（Python標準ライブラリのみ使用）。
設定例は pi/daemon/pi_kvm.conf.example を参照。

フィールド:
- host: バインドするローカルアドレス（既定"0.0.0.0"＝LAN全体にlisten）。
  127.0.0.1だけだとメイン機（Electron）からLAN経由で接続できない（issue #29）。
  実質的な接続元制限は allowed_ips が担う
- port: TCPサーバの待ち受けポート（既定8765）
- token: 認証トークン（平文）。token_file とどちらか一方のみ指定可
- token_file: 認証トークンを書いたファイルのパス（末尾の空白・改行は除去）
- auth_timeout: 認証（HELLO）を待つ秒数（既定5.0）
- allowed_ips: 送信元IPの許可リスト（空なら全許可）。
  "192.0.2.0/24" のようなCIDRまたは単一IP "192.0.2.10" を書ける
- hidg_kbd: キーボードHIDゴジェットデバイスのパス（既定/dev/hidg0）
- hidg_mouse: 絶対座標マウスHIDゴジェットデバイスのパス（既定/dev/hidg1）
- udc_state_path: UDC状態（configured/suspended等）を書いたファイルのパス。
  空なら起動時に /sys/class/udc を自動検出する（issue #29）
"""

from __future__ import annotations

import ipaddress
import json
import os
from dataclasses import dataclass, field

# 既定は 0.0.0.0（LAN全体に listen）。127.0.0.1 だけだとメイン機から LAN 経由で
# 接続できない（issue #29）。実質的な接続元制限は allowed_ips が担う。
DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8765
DEFAULT_AUTH_TIMEOUT = 5.0
DEFAULT_HIDG_KBD = "/dev/hidg0"
DEFAULT_HIDG_MOUSE = "/dev/hidg1"


class ConfigError(ValueError):
    """設定ファイルが不正・読めないときの例外。"""


@dataclass(frozen=True)
class Config:
    """デーモン設定（読み込み後に確定した値）。"""

    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    token: str = ""
    auth_timeout: float = DEFAULT_AUTH_TIMEOUT
    allowed_ips: tuple[ipaddress._BaseNetwork, ...] = field(default_factory=tuple)
    hidg_kbd: str = DEFAULT_HIDG_KBD
    hidg_mouse: str = DEFAULT_HIDG_MOUSE
    udc_state_path: str = ""


def _parse_host(raw: object) -> str:
    """host 文字列を検証する。不正なら ConfigError。"""
    if not isinstance(raw, str):
        raise ConfigError("hostは文字列でなければなりません")
    if not raw.strip():
        raise ConfigError("hostは空にできません")
    try:
        ipaddress.ip_address(raw.strip())
    except ValueError as exc:
        raise ConfigError(f"hostが不正です: {raw!r}（{exc}）") from exc
    return raw.strip()


def _parse_allowed_ips(raw: object) -> tuple[ipaddress._BaseNetwork, ...]:
    """許可リストを ipaddress のネットワーク集合へ変換する。"""
    if not isinstance(raw, list):
        raise ConfigError("allowed_ipsは文字列のリストでなければなりません")
    networks: list[ipaddress._BaseNetwork] = []
    for entry in raw:
        if not isinstance(entry, str):
            raise ConfigError(f"allowed_ipsの要素が文字列ではありません: {entry!r}")
        try:
            networks.append(ipaddress.ip_network(entry, strict=False))
        except ValueError as exc:
            raise ConfigError(f"allowed_ipsの要素が不正です: {entry!r}（{exc}）") from exc
    return tuple(networks)


def is_allowed_ip(addr: tuple[str, ...], networks: tuple[ipaddress._BaseNetwork, ...]) -> bool:
    """送信元アドレスが許可リスト（空なら全許可）に合うかを判定する。"""
    if not networks:
        return True
    try:
        ip = ipaddress.ip_address(addr[0])
    except ValueError:
        return False
    return any(ip in network for network in networks)


def load_config(path: str) -> Config:
    """JSON設定ファイルを読み込み、検証済みの Config を返す。"""
    if not os.path.exists(path):
        raise ConfigError(f"設定ファイルがありません: {path}")
    with open(path, "r", encoding="utf-8") as f:
        try:
            data = json.load(f)
        except json.JSONDecodeError as exc:
            raise ConfigError(f"設定ファイルのJSONが不正です: {path}（{exc}）") from exc
    if not isinstance(data, dict):
        raise ConfigError("設定ファイルの最上位はオブジェクトでなければなりません")

    port = int(data.get("port", DEFAULT_PORT))
    if not (0 < port <= 65535):
        raise ConfigError(f"portが範囲外です: {port}")

    token = data.get("token", "")
    token_file = data.get("token_file", "")
    if token and token_file:
        raise ConfigError("token と token_file は同時に指定できません")
    resolved_token = token
    if token_file:
        with open(token_file, "r", encoding="utf-8") as f:
            resolved_token = f.read().strip()
    if not resolved_token:
        raise ConfigError("トークンが指定されていません（token または token_file）")

    auth_timeout = float(data.get("auth_timeout", DEFAULT_AUTH_TIMEOUT))
    if auth_timeout <= 0:
        raise ConfigError(f"auth_timeoutが0以下です: {auth_timeout}")

    return Config(
        host=_parse_host(data.get("host", DEFAULT_HOST)),
        port=port,
        token=resolved_token,
        auth_timeout=auth_timeout,
        allowed_ips=_parse_allowed_ips(data.get("allowed_ips", [])),
        hidg_kbd=data.get("hidg_kbd", DEFAULT_HIDG_KBD),
        hidg_mouse=data.get("hidg_mouse", DEFAULT_HIDG_MOUSE),
        udc_state_path=data.get("udc_state_path", ""),
    )