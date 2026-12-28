#!/bin/sh
# Pi Zero 2WでHIDゴジェット（キーボード＋絶対座標マウス）を構成するスクリプト（issue #5）。
#
# - configfsで複合HIDゴジェットを構成する。start/stopはどちらも冪等。
# - キーボード: ブートキーボード準拠の8バイトreport。usage/logical maximumを
#   0xFFまで広げ、JISキー（半角/全角 usage 0x87、ひらがな 0x89 など）が
#   レポートを通るようにする。
# - マウス: 絶対座標マウスの6バイトreport。X/Yは0..32767、ボタン5つ、ホイール。
# - bus-powered、MaxPower 500mAを宣言する。
# - VID/PIDは汎用のもの（0x0525/nop-old-id）を使い、実在メーカーを騙らない。
# - 公開する機能はHIDの2つのみ。ストレージ・ネットワーク・シリアル・
#   オーディオ等の他のUSB機能は構成しない（操作対象PCからは純粋な
#   キーボード／マウスとしてのみ見える）。
# - HIDレポートIDは使わない（0）。OS側のbootプロトコルを壊さないため。
#
# 実行環境: Raspberry Pi（root、dwc2がOTGポートで有効な状態）
set -eu

# テスト（ゲート）用にsysfs/configfsのルートを上書きできるようにする（issue #19）。
# 実機では未設定で既定値を使う。
CONFIGFS_ROOT=${PI_KVM_CONFIGFS_ROOT:-/sys/kernel/config}
UDC_DIR=${PI_KVM_UDC_DIR:-/sys/class/udc}
GADGET_NAME=pi_kvm

# vendor 0x0525 / product 0x4750 は「nop-old-id」として広く使われる汎用値。
# 実在メーカーのIDは使わない。
VENDOR_ID=0x0525
PRODUCT_ID=0x4750
BDC_MAX_POWER=500 # mA

log() { printf '%s: %s\n' setup_hid "$*"; }
die() { printf '%s: %s\n' setup_hid "$*" >&2; exit 1; }

# UDC名の決定（issue #15）。
# 実機のUDC名はmicrob固定ではなく、Pi Zero 2 W（Pi OS）では
# 3f980000.usb などモデルごとに異なる。/sys/class/udc/ から自動検出し、
# 明示したい場合は環境変数 PI_KVM_UDC で上書きする。
#  - 複数UDCが存在しPI_KVM_UDCが未設定ならエラー（どれを使うか判断できない）
#  - UDCが1つも無い場合は空文字を返す（startは失敗、stop/statusは正常系）
resolve_udc() {
  if [ -n "${PI_KVM_UDC:-}" ]; then
    printf '%s' "$PI_KVM_UDC"
    return 0
  fi
  [ -d "$UDC_DIR" ] || return 0
  names=""
  n=0
  for d in "$UDC_DIR"/*; do
    [ -d "$d" ] || continue
    n=$((n + 1))
    names="$names $(basename "$d")"
  done
  if [ "$n" -eq 0 ]; then
    return 0
  elif [ "$n" -gt 1 ]; then
    die "UDCが複数検出されました（$names）。PI_KVM_UDCで明示してください"
  fi
  printf '%s' "${names# }"
}

UDC=$(resolve_udc)
if [ -n "$UDC" ]; then
  GADGET_PATH="$CONFIGFS_ROOT/udc/$UDC/gadgets/$GADGET_NAME"
  KBD_FUNC="$GADGET_PATH/functions/hid.kbd"
  MOUSE_FUNC="$GADGET_PATH/functions/hid.mouse"
fi

# /sys/class/udc/ にUDCのエントリがあるか（dwc2 overlayが無効なら作られない）
# ※ configfs（libcomposite）のロード状態には依存しない（issue #19）。
udc_class_present() {
  [ -n "$UDC" ] && [ -d "$UDC_DIR/$UDC" ]
}

# configfs側でゴジェット構成・バインドに使える状態か。
# libcompositeが未ロードだと /sys/kernel/config/usb_gadget が作られないため、
# 「UDCはあるがconfigfsが使える」状態を区別できるようにする（issue #19）。
usable_configfs() {
  [ -d "$CONFIGFS_ROOT/udc/$UDC" ]
}

# libcomposite をロードしてconfigfsのゴジェット用ディレクトリを作る（issue #19）。
# 実機では起動直後 libcomposite が未ロードのことがあり、
# /sys/kernel/config/usb_gadget が無いためゴジェット構成に失敗していた。
# modprobeが無い環境（テスト等）ではスキップし、以降の判定に任せる。
ensure_libcomposite() {
  # configfsが使えるなら何もしない（冪等）
  usable_configfs && return 0
  # configfs自体がマウントされていない場合も試行対象
  [ -d "$CONFIGFS_ROOT" ] || mkdir -p "$CONFIGFS_ROOT" 2>/dev/null || true
  if command -v modprobe >/dev/null 2>&1; then
    modprobe libcomposite 2>/dev/null || true
  fi
}

# このスクリプトのゴジェットがUDCにバインド済みか
is_bound() {
  cur=$(readlink -f "$CONFIGFS_ROOT/udc/$UDC/current_gadget" 2>/dev/null) || cur=""
  # readlinkの出力とGADGET_PATHが一致するかは realpath 経由で比べる
  # （symlinkの文字列一致だと経路表記の違いで誤判定し得る）
  [ -n "$cur" ] && [ "$cur" = "$(realpath "$GADGET_PATH")" ]
}

# start: configfsでゴジェットを構成し、UDCへバインドする（冪等）
do_start() {
  if ! udc_class_present; then
    if [ -z "$UDC" ]; then
      die "UDC が見つかりません。/sys/class/udc/ とdwc2 overlay等の確認が必要です（docs/pi-setup.md 参照）"
    fi
    die "UDC $UDC があるのにconfigfsに見つかりません（libcompositeのロード失敗の可能性）。modprobe libcomposite を実行し、configfs（/sys/kernel/config）がマウント済みか確認してください"
  fi
  # UDCはあるがlibcomposite未ロードで構成できない状態を先に解消する（issue #19）
  ensure_libcomposite
  if ! usable_configfs; then
    die "UDC $UDC があるのにconfigfsでゴジェットを構成できません（libcomposite 未ロードの可能性）。modprobe libcomposite と configfs のマウント（/sys/kernel/config）を確認してください"
  fi

  # 他名義のHIDゴジェットが残っていないか確認（壊れた構成を自動では直さない）
  for d in "$CONFIGFS_ROOT/udc/$UDC/gadgets"/*; do
    [ -d "$d" ] || continue
    [ "$d" = "$GADGET_PATH" ] && continue
    die "別の名義（$(basename "$d")）でゴジェットが残っています。手動で整理してください"
  done

  # 他ゴジェットがバインド中なら拒否（上書きしない）
  cur=$(cat "$CONFIGFS_ROOT/udc/$UDC/current_gadget" 2>/dev/null) || cur=""
  if [ -n "$cur" ] && [ "$cur" != "$GADGET_PATH" ]; then
    die "UDCには別のゴジェット（$cur）がバインドされています"
  fi

  # 既存のpi_kvmゴジェットはそのまま再利用（冪等）
  mkdir -p "$GADGET_PATH"
  printf '%s\n' "$VENDOR_ID" >"$GADGET_PATH/idVendor"
  printf '%s\n' "$PRODUCT_ID" >"$GADGET_PATH/idProduct"
  printf '%s\n' "bus-powered" >"$GADGET_PATH/bcdDevice"
  printf '%s\n' "$BDC_MAX_POWER" >"$GADGET_PATH/max_power"

  # HID関数2つ。functions/以下にmkdirするのが関数生成のトリガ。
  # キーボードが先に作られるため /dev/hidg0=キーボード、/dev/hidg1=マウスになる。
  if [ ! -d "$KBD_FUNC" ]; then
    mkdir -p "$KBD_FUNC"
    printf 'keyboard\n' >"$KBD_FUNC/protocol"
    printf '%s\n' 8 >"$KBD_FUNC/report_length"
  fi
  if [ ! -d "$MOUSE_FUNC" ]; then
    mkdir -p "$MOUSE_FUNC"
    printf 'mouse\n' >"$MOUSE_FUNC/protocol"
    printf '%s\n' 6 >"$MOUSE_FUNC/report_length"
  fi

  # レポート記述子（HIDレポートIDなし＝0で列挙される）
  write_kbd_report_desc
  write_mouse_report_desc

  # UDCへバインド（バインドでホストに列挙される）
  # 実機（Pi Zero 2 W）ではsymlink作成直後にcurrent_gadgetの読み取りが
  # 一瞬失敗することがあり、最大3回までリトライする（issue #19）。
  if ! is_bound; then
    n=0
    while true; do
      ln -sfn "$GADGET_PATH" "$CONFIGFS_ROOT/udc/$UDC/current_gadget" 2>/dev/null
      is_bound && break
      n=$((n + 1))
      if [ "$n" -ge 3 ]; then
        die "UDCへのバインドに失敗しました（configfsを確認してください）"
      fi
      sleep 1
    done
  fi
  log "HIDゴジェットを構成しました（キーボード8バイト・マウス6バイト、HID機能のみ）"
}

# stop: バインド解除と構成の削除（未構成でも成功＝冪等）
do_stop() {
  if ! usable_configfs; then
    log "configfsのゴジェット構成がありません（未構成扱いで成功）"
    return 0
  fi

  # バインド解除
  cur=$(cat "$CONFIGFS_ROOT/udc/$UDC/current_gadget" 2>/dev/null) || cur=""
  if [ "$cur" = "$GADGET_PATH" ]; then
    rm -f "$CONFIGFS_ROOT/udc/$UDC/current_gadget"
  fi

  # 構成の削除（ Functions → gadget の順に空ける。存在しなければスキップ）
  for f in hid.kbd hid.mouse; do
    [ -d "$GADGET_PATH/functions/$f" ] || continue
    # 記述子など属性は削除時に自動で消える。空ディレクトリとして削除する。
    rmdir "$GADGET_PATH/functions/$f" 2>/dev/null ||
      log "関数 $f の削除に失敗（使用中の可能性）。UDCバインドとhidgOFを閉じてから再実行してください"
  done
  if [ -d "$GADGET_PATH" ]; then
    rmdir "$GADGET_PATH" 2>/dev/null ||
      log "ゴジェット $GADGET_NAME の削除に失敗（使用中の可能性）"
  fi
  log "HIDゴジェットを解除しました（未構成でも成功）"
  return 0
}

# status: バインド状況の表示
do_status() {
  if usable_configfs && is_bound; then
    printf 'pi_kvm ゴジェット: バインド済み (%s)\n' "$CONFIGFS_ROOT/udc/$UDC/current_gadget"
  elif usable_configfs; then
    printf 'pi_kvm ゴジェット: 未バインド（UDC: %s）\n' "$UDC"
  elif [ -n "$UDC" ]; then
    # UDCはあるがconfigfsに見えない＝libcomposite 未ロードが原因の可能性（issue #19）
    printf 'pi_kvm ゴジェット: UDC %s は存在しますが、configfsが利用できません（libcomposite 未ロード？）\n' "$UDC"
  else
    printf 'pi_kvm ゴジェット: UDC なし（dwc2 overlayの確認。docs/pi-setup.md 参照）\n'
  fi
}

# キーボードのHID記述子。
# bootキーボード準拠の8バイトreport:
#   [modifier(1)][reserved(1)][keycode0..5(6)]
# usage/logical maximumを0xFFまで広げ、JISキー（0x87 半角/全角、0x89 ひらがな、
# 0x8E/0x8F かななど）がレポートを通るようにする。
write_kbd_report_desc() {
  cat >"$KBD_FUNC/report_desc" <<'EOF'
0x05, 0x01,        // Usage Page (Generic Desktop)
0x09, 0x06,        // Usage (Keyboard)
0xa1, 0x01,        // Collection (Application)
0x05, 0x07,        //   Usage Page (Keyboard/Keypad)
0x15, 0x00,        //   Logical Minimum (0)
0x25, 0xff,        //   Logical Maximum (255: JIS usage 0x87/0x89 等も通す)
0x75, 0x01,        //   Report Size (1)
0x95, 0x08,        //   Report Count (8)
0x81, 0x07,        //   Input (Data,Var,Abs) - bitfield: modifier byte
0x95, 0x01,        //   Report Count (1)
0x81, 0x03,        //   Input (Cnst,Var,Abs) - reserved byte
0x95, 0x06,        //   Report Count (6)
0x81, 0x00,        //   Input (Data,Array) - keycodes 6 byte
0xc0,              // End Collection
EOF
}

# 絶対座標マウスのHID記述子。6バイトreport:
#   [buttons(1)][x_lo][x_hi][y_lo][y_hi][wheel(1)]
# X/Yは0..32767の絶対座標。ボタン5つ、ホイール1つ。
# bootマウスとの互換性のためusage/collection構成は従来通り保つ。
write_mouse_report_desc() {
  cat >"$MOUSE_FUNC/report_desc" <<'EOF'
0x05, 0x01,        // Usage Page (Generic Desktop)
0x09, 0x02,        // Usage (Mouse)
0xa1, 0x01,        // Collection (Application)
0x09, 0x01,        //   Usage (Pointer)
0xa1, 0x00,        //   Collection (Physical)
0x05, 0x09,        //     Usage Page (Button)
0x19, 0x01,        //     Logical Minimum (1)
0x29, 0x05,        //     Logical Maximum (5)
0x75, 0x01,        //     Report Size (1)
0x95, 0x05,        //     Report Count (5)
0x81, 0x02,        //     Input (Data,Var,Abs) - 5 buttons
0x95, 0x01,        //     Report Count (1)
0x75, 0x03,        //     Report Size (3)
0x81, 0x03,        //     Input (Cnst,Var,Abs) - padding to byte
0x05, 0x01,        //     Usage Page (Generic Desktop)
0x09, 0x30,        //     Usage (X)
0x09, 0x31,        //     Usage (Y)
0x15, 0x00,        //     Logical Minimum (0)
0x26, 0xff, 0x7f,  //     Logical Maximum (32767)
0x75, 0x10,        //     Report Size (16)
0x95, 0x02,        //     Report Count (2)
0x81, 0x02,        //     Input (Data,Var,Abs) - X, Y
0x09, 0x38,        //     Usage (Wheel)
0x15, 0x81,        //     Logical Minimum (-127)
0x25, 0x7f,        //     Logical Maximum (127)
0x75, 0x08,        //     Report Size (8)
0x95, 0x01,        //     Report Count (1)
0x81, 0x06,        //     Input (Data,Var,Rel) - wheel
0xc0,              //   End Collection (Physical)
0xc0,              // End Collection (Application)
EOF
}

usage() {
  printf '使い方: setup_hid.sh {start|stop|status}\n'
  printf '  start : HIDゴジェットを構成しUDCにバインドする（冪等）\n'
  printf '  stop  : ゴジェットを解除する（未構成でも成功）\n'
  printf '  status: バインド状況を表示する\n'
}

case "${1:-}" in
  start) do_start ;;
  stop) do_stop ;;
  status) do_status ;;
  *) usage >&2; exit 2 ;;
esac
