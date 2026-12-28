"""設定読み込み（pi_kvm.config）のテスト（issue #4）。"""

from __future__ import annotations

import ipaddress
import json
import os
import tempfile
import unittest

from pi_kvm.config import (
    DEFAULT_AUTH_TIMEOUT,
    DEFAULT_HIDG_KBD,
    DEFAULT_HIDG_MOUSE,
    DEFAULT_HOST,
    DEFAULT_PORT,
    ConfigError,
    is_allowed_ip,
    load_config,
)


def _write_config(data: dict, token_file_content: str | None = None) -> str:
    """一時ディレクトリに設定ファイル（必要ならトークンファイルも）を書き、パスを返す。"""
    tmpdir = tempfile.mkdtemp()
    config_path = os.path.join(tmpdir, "config.json")
    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    if token_file_content is not None:
        token_path = os.path.join(tmpdir, "token.txt")
        with open(token_path, "w", encoding="utf-8") as f:
            f.write(token_file_content)
        config_path_data = json.loads(json.dumps(data, ensure_ascii=False))
        config_path_data["token_file"] = token_path
        with open(config_path, "w", encoding="utf-8") as f:
            json.dump(config_path_data, f)
    return config_path


class LoadConfigTests(unittest.TestCase):
    def test_default_config(self):
        """最小限の設定で既定値が適用されること。"""
        path = _write_config({"token": "abc"})
        config = load_config(path)
        self.assertEqual(config.host, DEFAULT_HOST)
        self.assertEqual(config.port, DEFAULT_PORT)
        self.assertEqual(config.token, "abc")
        self.assertEqual(config.auth_timeout, DEFAULT_AUTH_TIMEOUT)
        self.assertEqual(config.hidg_kbd, DEFAULT_HIDG_KBD)
        self.assertEqual(config.hidg_mouse, DEFAULT_HIDG_MOUSE)
        self.assertEqual(config.allowed_ips, ())

    def test_full_config(self):
        path = _write_config(
            {
                "host": "127.0.0.1",
                "port": 9000,
                "token": "xyz",
                "auth_timeout": 2.5,
                "allowed_ips": ["192.0.2.0/24"],
                "hidg_kbd": "/tmp/fake-kbd",
                "hidg_mouse": "/tmp/fake-mouse",
                "udc_state_path": "/tmp/udc-state",
            }
        )
        config = load_config(path)
        self.assertEqual(config.host, "127.0.0.1")
        self.assertEqual(config.port, 9000)
        self.assertEqual(config.auth_timeout, 2.5)
        self.assertEqual(config.hidg_kbd, "/tmp/fake-kbd")
        self.assertEqual(config.udc_state_path, "/tmp/udc-state")
        self.assertEqual(config.allowed_ips, (ipaddress.ip_network("192.0.2.0/24"),))

    def test_token_file(self):
        """token_fileからトークンを読み、末尾の改行を除去すること。"""
        path = _write_config({"port": 1234}, token_file_content="secret-token\n")
        config = load_config(path)
        self.assertEqual(config.token, "secret-token")

    def test_missing_file(self):
        with self.assertRaises(ConfigError):
            load_config("/nonexistent/config.json")

    def test_broken_json(self):
        tmpdir = tempfile.mkdtemp()
        path = os.path.join(tmpdir, "config.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write("{not json")
        with self.assertRaises(ConfigError):
            load_config(path)

    def test_no_token(self):
        path = _write_config({"port": 1234})
        with self.assertRaises(ConfigError):
            load_config(path)

    def test_both_token_and_token_file(self):
        path = _write_config({"token": "a", "token_file": "/tmp/t.txt"})
        with self.assertRaises(ConfigError):
            load_config(path)

    def test_bad_port(self):
        path = _write_config({"token": "a", "port": 0})
        with self.assertRaises(ConfigError):
            load_config(path)

    def test_bad_allowed_ips(self):
        path = _write_config({"token": "a", "allowed_ips": ["not-an-ip"]})
        with self.assertRaises(ConfigError):
            load_config(path)

    def test_bad_host(self):
        """hostはIPのみ許容（ホスト名や不正IPは拒否）。"""
        for bad in ("localhost", "1.2.3.999", "", 8765):
            path = _write_config({"token": "a", "host": bad})
            with self.assertRaises(ConfigError):
                load_config(path)

    def test_default_host(self):
        """hostの既定値は0.0.0.0（LAN全体にlisten、実質の制限はallowed_ips）。"""
        path = _write_config({"token": "a"})
        self.assertEqual(load_config(path).host, "0.0.0.0")


class AllowedIpTests(unittest.TestCase):
    def setUp(self):
        self.networks = (
            ipaddress.ip_network("192.0.2.0/24"),
            ipaddress.ip_network("198.51.100.0/24"),
        )

    def test_empty_allows_all(self):
        self.assertTrue(is_allowed_ip(("10.0.0.1", 1234), ()))

    def test_cidr_match(self):
        self.assertTrue(is_allowed_ip(("192.0.2.55", 1234), self.networks))

    def test_single_ip_match(self):
        self.assertTrue(is_allowed_ip(("198.51.100.7", 1234), self.networks))
        self.assertFalse(is_allowed_ip(("203.0.113.9", 1234), self.networks))

    def test_cidr_mismatch(self):
        self.assertFalse(is_allowed_ip(("192.0.3.1", 1234), self.networks))

    def test_unparsable_ip(self):
        self.assertFalse(is_allowed_ip(("garbage", 1234), self.networks))


if __name__ == "__main__":
    unittest.main()