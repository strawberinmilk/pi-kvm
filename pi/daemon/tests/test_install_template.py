"""設定テンプレート生成のテスト（issue #5）。

- pi/daemon/pi_kvm.conf.example が正しい内容・正しいJSONであることを確認する。
- pi/install.sh --print-config がテンプレートと同じ内容を出力することを確認する。
- install.sh の静的チェック（shellcheck）はゲート側で実施する。
"""

from __future__ import annotations

import json
import os
import subprocess
import unittest

REPO_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), os.pardir, os.pardir, os.pardir)
)
EXAMPLE_CONF = os.path.join(REPO_ROOT, "pi", "daemon", "pi_kvm.conf.example")
INSTALL_SH = os.path.join(REPO_ROOT, "pi", "install.sh")


class ConfigTemplateTests(unittest.TestCase):
    def test_example_is_valid_json(self):
        """設定テンプレートがパース可能なJSONであること。"""
        with open(EXAMPLE_CONF, encoding="utf-8") as f:
            data = json.load(f)
        self.assertIsInstance(data, dict)

    def test_example_has_required_keys(self):
        with open(EXAMPLE_CONF, encoding="utf-8") as f:
            data = json.load(f)
        for key in ("port", "token", "hidg_kbd", "hidg_mouse"):
            self.assertIn(key, data)
        self.assertEqual(data["port"], 8765)
        self.assertEqual(data["hidg_kbd"], "/dev/hidg0")
        self.assertEqual(data["hidg_mouse"], "/dev/hidg1")

    def test_example_token_is_placeholder(self):
        """テンプレートに実トークンが混入していないこと（公開リポジトリ対策）。"""
        with open(EXAMPLE_CONF, encoding="utf-8") as f:
            data = json.load(f)
        self.assertEqual(data["token"], "CHANGE_ME_ランダムな文字列")
        # tokenとtoken_fileの両方が実値で埋まっていないこと
        self.assertNotIn("token_file", data)

    def test_install_print_config_outputs_template(self):
        """install.sh --print-config がテンプレートと同一の内容を出力すること。"""
        result = subprocess.run(
            ["sh", INSTALL_SH, "--print-config"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        with open(EXAMPLE_CONF, encoding="utf-8") as f:
            expected = f.read()
        self.assertEqual(result.stdout, expected)

    def test_install_print_config_is_valid_json(self):
        result = subprocess.run(
            ["sh", INSTALL_SH, "--print-config"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertIn("token", data)


if __name__ == "__main__":
    unittest.main()