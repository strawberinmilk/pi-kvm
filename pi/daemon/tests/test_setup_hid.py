"""setup_hid.sh のUDC検出・configfs判定のテスト（issue #19）。

実機（Pi Zero 2 W・Pi OS）で観測された状態を再現する:
- /sys/class/udc/ には 3f980000.usb が存在する
- libcomposite 未ロードで configfs 側に usb_gadget / udc/<UDC> が無い
この状態でも「UDC が見付かりません」と誤報告せず、
libcomposite のロードを促すメッセージで失敗することを確認する。

sysfs/configfs のルートは環境変数（PI_KVM_UDC_DIR / PI_KVM_CONFIGFS_ROOT）
で上書きできるため、テストでは一時ディレクトリを模す。
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest

REPO_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), os.pardir, os.pardir, os.pardir)
)
SETUP_SH = os.path.join(REPO_ROOT, "pi", "gadget", "setup_hid.sh")

# 実機で観測されたUDC名（issue #19）
UDC_NAME = "3f980000.usb"


class SetupHidTests(unittest.TestCase):
    def _run(self, *args, udc_dirs=None, configfs_dirs=None, env=None):
        """setup_hid.sh を指定の偽sysfs/configfsで実行する。"""
        environment = os.environ.copy()
        # テスト外の実在UDC（如果有れば）の影響を受けないよう明示的に上書きしない
        environment.pop("PI_KVM_UDC", None)
        environment["PI_KVM_UDC_DIR"] = udc_dirs or ""
        environment["PI_KVM_CONFIGFS_ROOT"] = configfs_dirs or ""
        for key, value in (env or {}).items():
            environment[key] = value
        result = subprocess.run(
            ["sh", SETUP_SH, *args],
            capture_output=True,
            text=True,
            env=environment,
            check=False,
        )
        return result

    def _make_fake_udc(self, root: str) -> str:
        """$root/sys/class/udc/3f980000.usb を作り、sysfsルートを返す。"""
        udc_dir = os.path.join(root, "sys", "class", "udc")
        os.makedirs(os.path.join(udc_dir, UDC_NAME), exist_ok=True)
        return udc_dir

    def _make_fake_configfs(self, root: str) -> str:
        """$root/sys/kernel/config を作り、configfsルートを返す。

        libcompositeロード後の状態（udc/<UDC> あり、gadget未構成）を模す。
        """
        configfs_root = os.path.join(root, "sys", "kernel", "config")
        os.makedirs(os.path.join(configfs_root, "udc", UDC_NAME), exist_ok=True)
        return configfs_root

    def test_real_device_state_status_reports_libcomposite_issue(self):
        """実機状態（UDCはあるがconfigfsにudc/<UDC>が無い）でstatusが成功し、
        libcompositeの兆候を報告する。『UDC が見付かりません』にしない。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)  # configfsはmounted想定
            result = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            # UDC名が報告され、configfs/util不可（libcomposite）が原因だと分かる
            self.assertIn(UDC_NAME, result.stdout)
            self.assertIn("libcomposite", result.stdout)
            # 誤った「UDC が見付かりません」を出さないこと
            self.assertNotIn("UDC が見つかりません", result.stdout + result.stderr)

    def test_real_device_state_stop_is_idempotent(self):
        """実機状態でもstopは成功する（未構成扱い・冪等）。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)
            result = self._run("stop", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_real_device_state_start_fails_with_libcomposite_hint(self):
        """実機状態でstartは失敗するが、dwc2起因の誤メッセージではなく
        libcomposite/configfsの確認を促すメッセージであること。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("libcomposite", result.stderr)
            self.assertIn(UDC_NAME, result.stderr)
            # UDC検出自体は成功しているはず（dwc2 overlayの案内にしない）
            self.assertNotIn("dwc2", result.stderr)

    def test_configfs_ready_start_succeeds_and_is_idempotent(self):
        """libcompositeロード後（configfsにudc/<UDC>あり）のstartは成功し、
        冪等に再実行でき、statusはバインド済みと報告する。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            first = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(first.returncode, 0, first.stderr)
            gadget_path = os.path.join(
                configfs_root, "udc", UDC_NAME, "gadgets", "pi_kvm"
            )
            self.assertTrue(os.path.isdir(gadget_path))
            self.assertTrue(os.path.isdir(os.path.join(gadget_path, "functions", "hid.kbd")))
            self.assertTrue(os.path.isdir(os.path.join(gadget_path, "functions", "hid.mouse")))
            # 2回目のstartも成功すること（冪等）
            second = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(second.returncode, 0, second.stderr)
            status = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(status.returncode, 0, status.stderr)
            self.assertIn("バインド済み", status.stdout)

    def test_no_udc_start_fails_with_overlay_hint(self):
        """UDCが1つも無い場合はdwc2 overlayの確認を促すメッセージで失敗する。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = os.path.join(root, "sys", "class", "udc")
            os.makedirs(udc_dir, exist_ok=True)  # 空のsysfs
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("UDC が見つかりません", result.stderr)

    def test_multiple_udc_without_explicit_selection_fails(self):
        """UDCが複数ありPI_KVM_UDC未設定なら、どれを使うか判断できない旨エラー。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            os.makedirs(os.path.join(udc_dir, "another.usb"), exist_ok=True)
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)
            result = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("UDCが複数", result.stderr)

    def test_explicit_udc_selection(self):
        """PI_KVM_UDCでUDCを明示できること（複数UDC環境での運用）。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            os.makedirs(os.path.join(udc_dir, "another.usb"), exist_ok=True)
            configfs_root = self._make_fake_configfs(root)
            result = self._run(
                "status",
                udc_dirs=udc_dir,
                configfs_dirs=configfs_root,
                env={"PI_KVM_UDC": UDC_NAME},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(UDC_NAME, result.stdout)


if __name__ == "__main__":
    unittest.main()