"""setup_hid.sh のUDC検出・configfs判定のテスト（issue #19/#21）。

実機（Pi Zero 2 W・Pi OS）で観測された状態を再現する:
- /sys/class/udc/ には 3f980000.usb が存在する
- libcompositeロード済みなら configfs 側に usb_gadget/ が存在する
  （実機カーネルの正しい構成は $CONFIGFS_ROOT/usb_gadget/<gadget名>/）。

issue #21: 前提条件がすべて揃っている（UDCあり・usb_gadgetあり・
libcompositeロード済み）のにゴジェット構成に失敗していた。
旧実装は実在しない $CONFIGFS_ROOT/udc/<UDC>/... を見ていたため、
正しい sysfs 状態で start が成功し、UDCバインドまで完了することを検証する。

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

# 実機（Pi Zero 2 W）で観測されたUDC名（issue #19/#21）
UDC_NAME = "3f980000.usb"
GADGET_NAME = "pi_kvm"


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

        libcompositeロード後の状態（usb_gadget/ あり、gadget未構成）を模す。
        """
        configfs_root = os.path.join(root, "sys", "kernel", "config")
        os.makedirs(os.path.join(configfs_root, "usb_gadget"), exist_ok=True)
        return configfs_root

    def _make_real_device_configfs(self, root: str) -> str:
        """実機で観測された状態（issue #23）を再現し、configfsルートを返す。

        gadget pi_kvm が作られており、配下には bcdDevice などの属性ファイルと
        configs/・functions/・UDC（空）があるが、gadget直下に max_power 属性は
        存在しない（実機ではここへの書き込みがPermission deniedになる）。
        """
        configfs_root = os.path.join(root, "sys", "kernel", "config")
        gadget = os.path.join(configfs_root, "usb_gadget", GADGET_NAME)
        os.makedirs(gadget, exist_ok=True)
        # 実機の ls 出力に含まれる属性（空ファイルで模す。max_power は含めない）
        for name in (
            "bcdDevice",
            "bcdUSB",
            "bDeviceClass",
            "bDeviceProtocol",
            "bDeviceSubClass",
            "bMaxPacketSize0",
            "idProduct",
            "idVendor",
            "max_speed",
            "UDC",
        ):
            open(os.path.join(gadget, name), "w").close()
        for sub in ("configs", "functions", "strings"):
            os.makedirs(os.path.join(gadget, sub), exist_ok=True)
        return configfs_root

    def _make_issue25_configfs(self, root: str) -> str:
        """実機で観測されたbroken状態（issue #25）を再現し、configfsルートを返す。

        旧実装が中断したあとの状態:
        - configs/c.1 は作成済み（bmAttributes, MaxPower, strings）
        - functions/hid.kbd / hid.mouse も作成済み（dev, interval,
          no_out_endpoint, protocol, report_desc, report_length, subclass）
        - だが functions へのリンクは未作成・UDC未バインド
          （protocol に "mouse" を書いてI/O errorになり中断していた）
        """
        configfs_root = os.path.join(root, "sys", "kernel", "config")
        gadget = os.path.join(configfs_root, "usb_gadget", GADGET_NAME)
        os.makedirs(gadget, exist_ok=True)
        for name in ("idVendor", "idProduct", "bcdDevice", "bcdUSB", "UDC"):
            open(os.path.join(gadget, name), "w").close()
        os.makedirs(os.path.join(gadget, "strings"), exist_ok=True)
        config_dir = os.path.join(gadget, "configs", "c.1")
        os.makedirs(config_dir, exist_ok=True)
        for name in ("bmAttributes", "MaxPower"):
            open(os.path.join(config_dir, name), "w").close()
        os.makedirs(os.path.join(config_dir, "strings"), exist_ok=True)
        # 関数ディレクトリは作られているが未リンク（issue #25のbroken状態）
        func_attrs = (
            "dev",
            "interval",
            "no_out_endpoint",
            "protocol",
            "report_desc",
            "report_length",
            "subclass",
        )
        for func in ("hid.kbd", "hid.mouse"):
            func_dir = os.path.join(gadget, "functions", func)
            os.makedirs(func_dir, exist_ok=True)
            for attr in func_attrs:
                open(os.path.join(func_dir, attr), "w").close()
        return configfs_root

    def _gadget_path(self, configfs_root: str) -> str:
        return os.path.join(configfs_root, "usb_gadget", GADGET_NAME)

    def test_real_device_state_status_reports_libcomposite_issue(self):
        """実機状態（UDCはあるがlibcomposite未ロード＝usb_gadget/なし）で
        statusが成功し、確認したパスと libcomposite の兆候を報告する。
        『UDC が見付かりません』にしない。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)  # configfsはmounted想定
            result = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            # UDC名が報告され、確認したパスとlibcompositeが原因だと分かる
            self.assertIn(UDC_NAME, result.stdout)
            self.assertIn(os.path.join(configfs_root, "usb_gadget"), result.stdout)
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
        """libcomposite未ロード（usb_gadget/なし）状態でstartは失敗するが、
        dwc2起因の誤メッセージではなく、確認したパスとlibcomposite/configfsの
        確認を促すメッセージであること。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = os.path.join(root, "sys", "kernel", "config")
            os.makedirs(configfs_root, exist_ok=True)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("libcomposite", result.stderr)
            self.assertIn(UDC_NAME, result.stderr)
            self.assertIn(
                os.path.join(configfs_root, "usb_gadget"), result.stderr
            )  # どのパスを確認したか
            # UDC検出自体は成功しているはず（dwc2 overlayの案内にしない）
            self.assertNotIn("dwc2", result.stderr)

    def test_real_device_full_state_start_binds_gadget(self):
        """issue #21の再現テスト: 実機相当のsysfs状態
        （UDC 3f980000.usb あり・usb_gadget あり・libcompositeロード済み）で
        startが成功し、ゴジェットが実機カーネルの正しい位置
        $CONFIGFS_ROOT/usb_gadget/pi_kvm に構成され、UDCバインドまで
        完了することを確認する。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            gadget_path = self._gadget_path(configfs_root)
            self.assertTrue(os.path.isdir(gadget_path))
            self.assertTrue(
                os.path.isdir(os.path.join(gadget_path, "functions", "hid.kbd"))
            )
            self.assertTrue(
                os.path.isdir(os.path.join(gadget_path, "functions", "hid.mouse"))
            )
            # バインド済み: <gadget>/UDC にUDC名が入っている
            udc_file = os.path.join(gadget_path, "UDC")
            self.assertTrue(os.path.isfile(udc_file))
            self.assertIn(UDC_NAME, open(udc_file).read())
            # statusもバインド済みと報告する
            status = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(status.returncode, 0, status.stderr)
            self.assertIn("バインド済み", status.stdout)

    def test_configfs_ready_start_succeeds_and_is_idempotent(self):
        """libcompositeロード後（configfsにusb_gadget/あり）のstartは成功し、
        冪等に再実行でき、statusはバインド済みと報告する。stop後は
        未構成に戻り、もう一度stopしても成功する。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            first = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(first.returncode, 0, first.stderr)
            gadget_path = self._gadget_path(configfs_root)
            self.assertTrue(os.path.isdir(gadget_path))
            self.assertTrue(
                os.path.isdir(os.path.join(gadget_path, "functions", "hid.kbd"))
            )
            self.assertTrue(
                os.path.isdir(os.path.join(gadget_path, "functions", "hid.mouse"))
            )
            # 2回目のstartも成功すること（冪等）
            second = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(second.returncode, 0, second.stderr)
            status = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(status.returncode, 0, status.stderr)
            self.assertIn("バインド済み", status.stdout)
            # stopは未構成に戻す（冪等）
            stopped = self._run("stop", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(stopped.returncode, 0, stopped.stderr)
            self.assertFalse(os.path.exists(gadget_path))
            again = self._run("stop", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(again.returncode, 0, again.stderr)

    def test_real_device_state_without_max_power_attr_start_succeeds(self):
        """issue #23の再現テスト: 実機相当のconfigfsツリー
        （gadget直下にmax_power属性なし）でstartが成功し、UDCバインドまで
        完了すること。旧実装は $GADGET_PATH/max_power を書いていたため
        Permission denied で set -e により構成全体が中断していた。
        MaxPowerは config 側（configs/<config>/MaxPower）に宣言する。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_real_device_configfs(root)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            # 旧実装のようなmax_power書き込みエラーが出ないこと
            self.assertNotIn("Permission denied", result.stderr)
            self.assertNotIn("cannot create", result.stderr)
            gadget_path = self._gadget_path(configfs_root)
            # バインド済み: <gadget>/UDC にUDC名が入っている
            self.assertIn(
                UDC_NAME, open(os.path.join(gadget_path, "UDC")).read()
            )
            # HID関数も構成されている（/dev/hidg0/hidg1が作られる前提）
            self.assertTrue(
                os.path.isdir(os.path.join(gadget_path, "functions", "hid.kbd"))
            )
            self.assertTrue(
                os.path.isdir(os.path.join(gadget_path, "functions", "hid.mouse"))
            )
            # MaxPowerはgadget直下ではなくconfig側に宣言される（500mA）
            max_power_file = os.path.join(
                gadget_path, "configs", "c.1", "MaxPower"
            )
            self.assertTrue(os.path.isfile(max_power_file))
            self.assertIn("500", open(max_power_file).read())

    def test_start_succeeds_when_max_power_write_fails(self):
        """MaxPower属性が存在しない／書けない環境（書き込みが失敗する）でも
        構成全体が中断しないこと（警告のみで続行し、UDCバインドは成功する）。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            gadget_path = self._gadget_path(configfs_root)
            # configディレクトリを作り、MaxPowerを書き込み不可能にする
            # （ディレクトリを同名で作ると、rootでも書き込めない＝書込失敗を再現）
            config_dir = os.path.join(gadget_path, "configs", "c.1")
            os.makedirs(config_dir, exist_ok=True)
            os.mkdir(os.path.join(config_dir, "MaxPower"))
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            # max power宣言は失敗している旨の警告が出るが中断しない
            self.assertIn("MaxPower", result.stdout)
            # バインドは成功している
            self.assertIn(
                UDC_NAME, open(os.path.join(gadget_path, "UDC")).read()
            )

    def test_issue25_broken_state_start_succeeds_and_links_functions(self):
        """issue #25の再現テスト: 実機で観測されたbroken状態
        （configs/c.1とfunctionsは作れているが未リンク・UDC未バインド）で
        startが成功すること。
        - functions へのシンボリックリンクが作られる（未リンクだとバインド時に
          「missing link to hid.kbd」となり /dev/hidg0/hidg1 が作られない）
        - protocol には実機f_hidが受理する数値が入る（キーボード=1、
          マウス=2。issue #27）。旧実装の "mouse"/"boot" などの文字列は
          実機f_hidは EIO＝printf: I/O error になる
        - report_desc にはバイナリのHID記述子が入る（先頭4バイトを検査）
        - UDCバインドまで完了する
        """
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_issue25_configfs(root)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            # 旧実装のI/O error（"mouse"/"keyboard" をprotocolへ書いた）が
            # 再現しないこと
            self.assertNotIn("I/O error", result.stdout + result.stderr)
            gadget_path = self._gadget_path(configfs_root)
            config_dir = os.path.join(gadget_path, "configs", "c.1")
            # functions へのリンクが作られていること
            for func in ("hid.kbd", "hid.mouse"):
                link = os.path.join(config_dir, func)
                self.assertTrue(
                    os.path.islink(link),
                    f"{link} がシンボリックリンクになっていない",
                )
                self.assertEqual(
                    os.path.realpath(link),
                    os.path.realpath(os.path.join(gadget_path, "functions", func)),
                )
            # protocol は実機f_hidが受理する数値（issue #27）になっていること
            kbd_protocol = open(os.path.join(gadget_path, "functions", "hid.kbd", "protocol")).read()
            mouse_protocol = open(os.path.join(gadget_path, "functions", "hid.mouse", "protocol")).read()
            self.assertEqual(kbd_protocol.strip(), "1")  # キーボード=1
            self.assertEqual(mouse_protocol.strip(), "2")  # マウス=2
            self.assertNotIn("keyboard", mouse_protocol + kbd_protocol)
            self.assertNotIn("mouse", mouse_protocol)  # "mouse"は不正値
            self.assertNotIn("boot", mouse_protocol + kbd_protocol)  # 文字列は不正値
            # report_desc はバイナリのHID記述子（先頭: Usage Page(Desktop)
            # + Usage のITEMで始まる。文字列のまま書いていないこと）
            kbd_desc = open(os.path.join(gadget_path, "functions", "hid.kbd", "report_desc"), "rb").read()
            mouse_desc = open(os.path.join(gadget_path, "functions", "hid.mouse", "report_desc"), "rb").read()
            self.assertEqual(kbd_desc[:4], b"\x05\x01\x09\x06")  # Keyboard usage
            self.assertEqual(mouse_desc[:4], b"\x05\x01\x09\x02")  # Mouse usage
            # 記述子の長さ（kbd 45バイト / mouse 60バイト）
            # kbdはissue #46で標準ブートキーボード形式に差し替え
            # mouseはissue #36で相対座標化（Logical Min -32767の符号付きX/Y）
            self.assertEqual(len(kbd_desc), 45)
            self.assertEqual(len(mouse_desc), 60)
            # issue #43: 相対X/YのLogical Min/Maxは16ビットデータ幅の
            # 項目（タグ 0x16=Logical Minimum 2バイト / 0x26=Logical
            # Maximum 2バイト）。旧版は 0x15/0x25（1バイト）のタグだったため
            # 後続バイトを項目境界と誤認し、記述子全体が不正になった。
            # Logical Min(-32767)=0x8001、Logical Max(32767)=0x7FFF。
            # 詳細な構造検証は test_hid_report_desc.py を参照。
            self.assertIn(b"\x16\x01\x80", mouse_desc)
            self.assertIn(b"\x26\xff\x7f", mouse_desc)
            # UDCバインドまで完了していること
            self.assertIn(
                UDC_NAME,
                open(os.path.join(gadget_path, "UDC")).read(),
            )
            # statusはバインド済みと報告する
            status = self._run("status", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(status.returncode, 0, status.stderr)
            self.assertIn("バインド済み", status.stdout)

    def test_issue27_protocol_attributes_are_numeric(self):
        """issue #27の再現テスト: 実機のconfigfs f_hidは protocol 属性に
        数値（キーボード=1、マウス=2）だけを受理し、文字列（"boot"/"report"）は
        EIO＝printf: I/O error になる。startが成功し、protocolへ正しく
        数値が書かれていること、protocolへの書込失敗が起きていないことを
        実機相当の属性仕様で検証する。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            # protocol への書込失敗が出ないこと（旧実装はI/O errorで中断した）
            self.assertNotIn("I/O error", result.stdout + result.stderr)
            self.assertNotIn("protocol への書き込みに失敗", result.stdout + result.stderr)
            gadget_path = self._gadget_path(configfs_root)
            kbd_protocol = open(os.path.join(gadget_path, "functions", "hid.kbd", "protocol")).read()
            mouse_protocol = open(os.path.join(gadget_path, "functions", "hid.mouse", "protocol")).read()
            self.assertEqual(kbd_protocol.strip(), "1")  # キーボード=bootプロトコル
            self.assertEqual(mouse_protocol.strip(), "2")  # マウス=reportのみ

    def test_issue29_keyboard_boot_subclass(self):
        """issue #29の再現テスト: ホスト側でboot keyboardとして扱われるには
        bInterfaceSubClass=1（Boot）が必要。start成功後、
        hid.kbd/subclass に 1 が書かれていること。
        マウス（reportのみ・相対座標）はSubClass 0 のままでよい（未設定）。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            gadget_path = self._gadget_path(configfs_root)
            kbd_subclass = open(
                os.path.join(gadget_path, "functions", "hid.kbd", "subclass")
            ).read()
            self.assertEqual(kbd_subclass.strip(), "1")  # boot keyboard
            # マウスはSubClass未設定（0のまま・reportのみ）
            mouse_subclass = os.path.join(
                gadget_path, "functions", "hid.mouse", "subclass"
            )
            self.assertFalse(
                os.path.exists(mouse_subclass),
                "マウスにsubclassを書いていない（デフォルト0のままでよい）",
            )

    def test_issue25_broken_state_start_is_idempotent(self):
        """issue #25のbroken状態からstartを2回実行しても両方成功し、
        2回目にはリンク済み関数を再利用する（冪等）。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_issue25_configfs(root)
            first = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(first.returncode, 0, first.stderr)
            second = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(second.returncode, 0, second.stderr)
            gadget_path = self._gadget_path(configfs_root)
            config_dir = os.path.join(gadget_path, "configs", "c.1")
            self.assertTrue(os.path.islink(os.path.join(config_dir, "hid.kbd")))
            self.assertTrue(os.path.islink(os.path.join(config_dir, "hid.mouse")))

    def test_write_attr_failure_reports_path_and_value(self):
        """configfs属性への書き込み失敗時に、どのパスへ何を書こうとしたか
        がstderrに分かること（実機のjournalで原因を追えるように、issue #25）。
        書き込み先をディレクトリにすると、rootでも書き込めないため
        書込失敗を再現できる。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            gadget_path = self._gadget_path(configfs_root)
            # bcdDevice の書き込み先をディレクトリにして失敗を再現
            os.makedirs(os.path.join(gadget_path, "bcdDevice"), exist_ok=True)
            result = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertNotEqual(result.returncode, 0)
            stderr = result.stderr
            # どのパスへ・どんな値を書こうとして失敗したかが分かる
            self.assertIn("bcdDevice", stderr)
            self.assertIn("0x0200", stderr)
            self.assertIn(
                os.path.join(gadget_path, "bcdDevice"), stderr
            )
            self.assertIn("書き込みに失敗", stderr)

    def test_issue25_stop_removes_config_links(self):
        """issue #25構成（リンク済み・バインド済み）のstopが成功し、
        リンクとgadget構成が削除されること。"""
        with tempfile.TemporaryDirectory() as root:
            udc_dir = self._make_fake_udc(root)
            configfs_root = self._make_fake_configfs(root)
            start = self._run("start", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(start.returncode, 0, start.stderr)
            gadget_path = self._gadget_path(configfs_root)
            stopped = self._run("stop", udc_dirs=udc_dir, configfs_dirs=configfs_root)
            self.assertEqual(stopped.returncode, 0, stopped.stderr)
            self.assertFalse(os.path.exists(gadget_path))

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