#!/bin/sh
# Pi Zero 2WでHIDゴジェット（キーボード＋相対座標マウス）を構成するスクリプト（issue #5）。
# issue #36でマウスは絶対座標から相対座標（移動量）方式に変更。
#
# - configfsで複合HIDゴジェットを構成する。start/stopはどちらも冪等。
# - HID関数の属性は実機カーネル（f_hid）の仕様に合わせる:
#   protocol には数値を書く（キーボード=1、マウス=2。文字列は
#   受け付けず EIO＝printf: I/O error になる。issue #25/#27）、
#   subclass はキーボードのみ1（Boot）を書く。マウスは report-only の
#   相対座標マウスなので0（非Boot）のまま（issue #29）。
#   report_desc にはバイナリのHID記述子そのものを書き、
#   関数は configs/<config>/ へのシンボリックリンクで連結する。
# - キーボード: bootプロトコル準拠の8バイトreport。usage/logical maximumを
#   0xFFまで広げ、JISキー（半角/全角 usage 0x87、ひらがな 0x89 など）が
#   レポートを通るようにする。
# - マウス: 相対座標マウスの6バイトreport。X/Yは-32767..32767の移動量
#   （相対座標）。ボタン5つ、ホイール。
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
BDC_DEVICE=0x0200 # device release（bcdDevice）。実機では数値（16進）で書く
BDC_MAX_POWER=500 # mA

log() { printf '%s: %s\n' setup_hid "$*"; }
die() { printf '%s: %s\n' setup_hid "$*" >&2; exit 1; }

# configfs属性への書き込み（issue #25）。
# 失敗時に「どのパスへ何を書こうとして失敗したか」をstderrへ出してから
# 終了する（実機のjournalで原因が追えるように）。
# 第3引数に1を渡すと、失敗しても終了せず1を返す（許容書き込み用）。
write_attr() {
  path=$1
  value=$2
  tolerate=${3:-0}
  if printf '%s\n' "$value" >"$path" 2>/dev/null; then
    return 0
  fi
  printf 'setup_hid: %s への書き込みに失敗しました（value: %s, path: %s）\n' "$path" "$value" "$path" >&2
  if [ "$tolerate" -eq 1 ]; then
    return 1
  fi
  exit 1
}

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

# 実機（Linux kernel）のconfigfsゴジェット構成は
#   $CONFIGFS_ROOT/usb_gadget/<gadget名>/
# であり、gadget名で直接作成する。バインドは
#   <gadget>/UDC にUDC名を書く（解除は空文字）。
# 旧実装の $CONFIGFS_ROOT/udc/<UDC>/... は実在しない構成で、
# libcompositeロード済みでも always false になっていた（issue #21）。
# UDC未検出でも変数は未設定のままにしない（set -u の未変数エラー防止）。
GADGET_CONFIG_DIR="$CONFIGFS_ROOT/usb_gadget"
GADGET_PATH="$GADGET_CONFIG_DIR/$GADGET_NAME"
KBD_FUNC="$GADGET_PATH/functions/hid.kbd"
MOUSE_FUNC="$GADGET_PATH/functions/hid.mouse"

UDC=$(resolve_udc)

# /sys/class/udc/ にUDCのエントリがあるか（dwc2 overlayが無効なら作られない）
# ※ configfs（libcomposite）のロード状態には依存しない（issue #19）。
udc_class_present() {
  [ -n "$UDC" ] && [ -d "$UDC_DIR/$UDC" ]
}

# configfs（libcomposite）側のゴジェット用ディレクトリが使える状態か（issue #21）。
# libcompositeがロード済みなら usb_gadget/ が存在する。テスト環境（modprobe不可）
# ではディレクトリ有無のみで判定する。
usable_configfs() {
  [ -d "$GADGET_CONFIG_DIR" ]
}

# libcomposite をロードしてconfigfsのゴジェット用ディレクトリを使う状態にする（issue #21）。
# 実機では起動直後 libcomposite が未ロードのことがあり、
# modprobe libcomposite が /sys/kernel/config/usb_gadget を作れるようにする。
# modprobeが無い環境（テスト等）ではスキップし、以降の判定に任せる。
ensure_libcomposite() {
  # すでにゴジェット用ディレクトリがあれば何もしない（冪等）
  [ -d "$GADGET_CONFIG_DIR" ] && return 0
  if command -v modprobe >/dev/null 2>&1; then
    modprobe libcomposite 2>/dev/null || true
  fi
  # modprobe後、usb_gadget/ ができたか確認（実機での反映待ち）
  # できなければ usable_configfs 側の判定が失敗する。
}

# このスクリプトのゴジェットがUDCにバインド済みか。
# バインド状態は <gadget>/UDC の内容（実機では読み取り専用）で判定する。
is_bound() {
  [ -f "$GADGET_PATH/UDC" ] || return 1
  bound=$(cat "$GADGET_PATH/UDC" 2>/dev/null) || bound=""
  [ -n "$bound" ] && [ "$bound" = "$UDC" ]
}

# start: configfsでゴジェットを構成し、UDCへバインドする（冪等）
do_start() {
  if ! udc_class_present; then
    if [ -z "$UDC" ]; then
      die "UDC が見つかりません（$UDC_DIR にエントリがありません）。dwc2 overlay等の確認が必要です（docs/pi-setup.md 参照）"
    fi
    die "UDC $UDC へのエントリ $UDC_DIR/$UDC が存在しません。dwc2 の状態を確認してください"
  fi
  # UDCはあるがlibcomposite未ロードで構成できない状態を先に解消する（issue #19/#21）
  ensure_libcomposite
  if ! usable_configfs; then
    die "libcomposite が使えません（$GADGET_CONFIG_DIR が存在しません。UDC: ${UDC:-なし}）。modprobe libcomposite を root で実行し、configfs（$CONFIGFS_ROOT）がマウント済みか確認してください"
  fi

  # 既存のpi_kvmゴジェットはそのまま再利用（冪等）
  # 実機では mkdir -p の success/fail だけでは作れたか分からないため、
  # 以降の属性書き込みで確認する。
  mkdir -p "$GADGET_PATH" 2>/dev/null || true
  if ! printf '%s\n' "$VENDOR_ID" >"$GADGET_PATH/idVendor" 2>/dev/null; then
    die "configfs ゴジェット用ディレクトリ $GADGET_CONFIG_DIR を使えません（libcomposite のロード失敗、または $CONFIGFS_ROOT が読み取り専用／未マウント）。'modprobe libcomposite' と configfs のマウントを確認してください"
  fi
  write_attr "$GADGET_PATH/idProduct" "$PRODUCT_ID"
  write_attr "$GADGET_PATH/bcdDevice" "$BDC_DEVICE"
  declare_max_power

  # 旧実装が無効な属性値のまま残した関数ディレクトリ（issue #25: protocolに
  # "mouse" を書いてI/O errorになり、関数は作れたのに未リンクの状態で
  # 中断していた）は破棄して作り直す。すでにconfigへリンク済み
  # （バインド状態）のものはそのまま再利用する。
  reset_existing_func "$KBD_FUNC"
  reset_existing_func "$MOUSE_FUNC"

  # HID関数2つ。functions/以下にmkdirするのが関数生成のトリガ。
  # キーボードが先に作られるため /dev/hidg0=キーボード、/dev/hidg1=マウスになる。
  # 実機f_hidのprotocol属性は数値を受理する（キーボード=1、マウス=2）。
  # "boot"/"report" などの文字列や "keyboard"/"mouse" を書くと
  # EIO（printf: I/O error）になる（issue #25/#27）。
  # ここではキーボードをbootプロトコル（1）、マウスをreportのみ（2）とし、
  # report_desc はバイナリで書く（f_hidはパース可能な記述子だけを受理する）。
  # キーボードには subclass=1（Boot）を明示し、ホスト側で
  # bInterfaceSubClass=Boot として扱わせる（issue #29）。
  if [ ! -d "$KBD_FUNC" ]; then
    mkdir -p "$KBD_FUNC"
    write_kbd_report_desc
    write_attr "$KBD_FUNC/protocol" 1 # プロトコルは数値（キーボード=1）。issue #27
    write_attr "$KBD_FUNC/subclass" 1 # bInterfaceSubClass=Boot（1）。boot keyboardとして列挙させるため（issue #29）
    write_attr "$KBD_FUNC/report_length" 8
  fi
  if [ ! -d "$MOUSE_FUNC" ]; then
    mkdir -p "$MOUSE_FUNC"
    write_mouse_report_desc
    write_attr "$MOUSE_FUNC/protocol" 2 # プロトコルは数値（マウス=2）。issue #27
    write_attr "$MOUSE_FUNC/report_length" 6
  fi

  # 関数をconfigへリンクする。このリンクが無いとバインド時に
  # 「missing link to hid.kbd」となり /dev/hidg0/hidg1 が作られない
  # （issue #25: configs/c.1 は作れているのにfunctionsが未リンクだった）。
  link_function hid.kbd "$KBD_FUNC"
  link_function hid.mouse "$MOUSE_FUNC"

  # UDCへバインド（バインドでホストに列挙される）。
  # <gadget>/UDC にUDC名を書く。実機（Pi Zero 2 W）では書き込み直後に
  # 読み取りが反映されないことがあり、最大3回までリトライする（issue #21）。
  if ! is_bound; then
    n=0
    while true; do
      printf '%s\n' "$UDC" >"$GADGET_PATH/UDC" 2>/dev/null || true
      is_bound && break
      n=$((n + 1))
      if [ "$n" -ge 3 ]; then
        die "UDC $UDC へのバインドに失敗しました（$GADGET_PATH/UDC を確認してください。バインド済みか、libcomposite の状態を確認）"
      fi
      sleep 1
    done
  fi
  log "HIDゴジェットを構成しました（キーボード8バイト・マウス6バイト、HID機能のみ）"
}

# MaxPower宣言（issue #23）。
# 実機のconfigfsにはgadget直下に max_power 属性は無く、
# $GADGET_PATH/max_power への書き込みはPermission deniedになる。
# MaxPowerは config 側（configs/<config>/MaxPower、単位mA）の属性であり、
# configs/c.1 を作成してその側に書く。属性が存在しない場合や書き込みに
# 失敗しても、構成全体は中断せず警告のみで続行する。
declare_max_power() {
  config_dir="$GADGET_PATH/configs/c.1"
  if ! mkdir -p "$config_dir" 2>/dev/null; then
    log "configディレクトリ $config_dir を作れなかったためmax power宣言をスキップします"
    return 0
  fi
  if ! write_attr "$config_dir/MaxPower" "$BDC_MAX_POWER" 1; then
    log "MaxPower（$config_dir/MaxPower）が存在しないか書けなかったため、max power宣言なしで続行します"
  fi
}

# HID関数をconfigs/c.1へシンボリックリンクする（issue #25）。
# 既存リンクは再作成しない（冪等）。
link_function() {
  name=$1
  func_path=$2
  link="$GADGET_PATH/configs/c.1/$name"
  if [ -L "$link" ]; then
    return 0
  fi
  if ! ln -sfn "$func_path" "$link" 2>/dev/null; then
    die "HID関数のリンク $link を作成できませんでした（$func_path → configs/c.1。function未作成か、バインド済みの可能性があります）"
  fi
}

# 未リンクの既存関数ディレクトリを破棄する（issue #25）。
# 実機のconfigfsでは、未リンク・未バインドの関数ディレクトリは
# rmdir だけで削除できる（属性ファイルはrmdirと同時に消える）。
# テスト環境（tmpfs）では属性ファイルを先に消してからrmdirする。
reset_existing_func() {
  func_path=$1
  name=$(basename "$func_path")
  link="$GADGET_PATH/configs/c.1/$name"
  [ -d "$func_path" ] || return 0
  if [ -L "$link" ]; then
    return 0 # リンク済み（バインド状態の可能性）: そのまま再利用
  fi
  # まずrmdir（実機configfsではこれで消える）。
  # テスト環境（tmpfs）では属性ファイルが残るのでremove_treeで消す。
  # remove_treeはディレクトリ自体も削除するため、成否はrmdirの再実行では
  # なくディレクトリの残存で判定する（issue #25）。
  rmdir "$func_path" 2>/dev/null || remove_tree "$func_path" 2>/dev/null || true
  if [ -d "$func_path" ]; then
    die "既存の関数ディレクトリ $func_path を削除できませんでした（バインド中／使用中の可能性）。setup_hid.sh stop を実行してから再実行してください"
  fi
}

# configfsのディレクトリ/属性を削除する（real rmは使わない＝テスト環境の
# 偽configfsでも完結するよう find/sort で自前削除する）
remove_tree() {
  path=$1
  [ -e "$path" ] || return 0
  # 深い順に削除（ファイル→ディレクトリ）
  find "$path" -depth -print | while IFS= read -r entry; do
    if [ -d "$entry" ]; then
      rmdir "$entry" 2>/dev/null || rm -rf "$entry"
    else
      rm -f "$entry"
    fi
  done
}

# stop: バインド解除と構成の削除（未構成でも成功＝冪等）
do_stop() {
  if [ ! -d "$GADGET_PATH" ]; then
    log "configfsのゴジェット構成がありません（未構成扱いで成功）"
    return 0
  fi

  # バインド解除: <gadget>/UDC に空文字を書く（実機の正規手順）
  if [ -f "$GADGET_PATH/UDC" ]; then
    printf '' >"$GADGET_PATH/UDC" 2>/dev/null || true
  fi

  # 構成の削除（config→リンク→Functions→gadget の順）。実機configfsの属性
  # ファイルは削除コマンドが存在しないため rm を使わず自前の remove_tree で消す。
  config_dir="$GADGET_PATH/configs/c.1"
  if [ -d "$config_dir" ]; then
    for f in hid.kbd hid.mouse; do
      [ -L "$config_dir/$f" ] && rm -f "$config_dir/$f"
    done
    remove_tree "$GADGET_PATH/configs/c.1" || log "config の削除に失敗（使用中の可能性）"
  fi
  for f in hid.kbd hid.mouse; do
    [ -d "$GADGET_PATH/functions/$f" ] || continue
    remove_tree "$GADGET_PATH/functions/$f" ||
      log "関数 $f の削除に失敗（使用中の可能性）。UDCバインドとhidgOFを閉じてから再実行してください"
  done
  remove_tree "$GADGET_PATH" ||
    log "ゴジェット $GADGET_NAME の削除に失敗（使用中の可能性）"
  log "HIDゴジェットを解除しました（未構成でも成功）"
  return 0
}

# status: バインド状況の表示
# どのパスを確認したかを常に含める（issue #21: 失敗箇所の特定しやすさ）
do_status() {
  # UDCの検出状況も明示する（確認したパス）
  if [ -n "$UDC" ]; then
    printf 'UDC: %s（%s）\n' "$UDC" "$UDC_DIR/$UDC"
  else
    printf 'UDC: なし（%s にエントリがありません）\n' "$UDC_DIR"
  fi
  if [ -d "$GADGET_PATH" ]; then
    if is_bound; then
      printf 'pi_kvm ゴジェット: バインド済み（UDC: %s, %s/UDC）\n' "$UDC" "$GADGET_PATH"
    else
      printf 'pi_kvm ゴジェット: 未バインド（%s/UDC を確認）\n' "$GADGET_PATH"
    fi
  elif [ -d "$GADGET_CONFIG_DIR" ]; then
    # configfsは使えるが pi_kvm ゴジェット未構成
    printf 'pi_kvm ゴジェット: 未構成（%s に %s はありません）\n' "$GADGET_CONFIG_DIR" "$GADGET_NAME"
  elif [ -n "$UDC" ]; then
    # UDCはあるがconfigfs（libcomposite）が利用できない状態（issue #21）
    printf 'pi_kvm ゴジェット: UDC %s は存在しますが、configfsが利用できません（libcomposite 未ロード？ %s を確認）\n' "$UDC" "$GADGET_CONFIG_DIR"
  else
    printf 'pi_kvm ゴジェット: 構成できません（%s にエントリがありません。dwc2 overlayの確認。docs/pi-setup.md 参照）\n' "$UDC_DIR"
  fi
}

# configfs属性へのバイナリ書き込み（report_desc用、issue #25）。
# f_hidのreport_descはHID記述子の生バイナリをそのまま書き込む必要がある。
# 引数は\NNN（8進）エスケープを含む文字列1つで、printf '%b'が
# 1文字=1バイトとして解釈して書き出す。\xNNはdash（Pi OSの /bin/sh）の
# printf '%b'では解釈されないため8進エスケープを使う。
# 書き込み失敗時はどのパスへ失敗したかを出して終了する。
write_desc() {
  path=$1
  if ! printf '%b' "$2" >"$path"; then
    printf 'setup_hid: %s へのHID記述子（%sバイト）の書き込みに失敗しました（path: %s）\n' "$path" "$(printf '%b' "$2" | wc -c)" "$path" >&2
    exit 1
  fi
}

# キーボードのHID記述子（生バイナリ）。
# bootキーボード準拠の8バイトreport:
#   [modifier(1)][reserved(1)][keycode0..5(6)]
# usage/logical maximumを0xFFまで広げ、JISキー（0x87 半角/全角、0x89 ひらがな、
# 0x8E/0x8F かななど）がレポートを通るようにする。
#
# 【issue #43】キー配列のInputの前に Usage Page 0x07 (Keyboard) /
# Usage Minimum 0x00 / Usage Maximum 0xFF を宣言し、logical rangeも
# 0..0xFF（1バイト）に揃えた。旧版は宣言が抜けており、また末尾の
# 余分な定数Input（0x81 0x03）とReport Sizeの指定漏れで、ホストが
# bootキーボードとして読めない不正な記述子になっていた（Windowsは
# HID記述子を弾き、EAGAINでレポートが全破棄される）。
#
# 【issue #46】標準ブートキーボード（HID spec Appendix B）準拠の
# 記述子に差し替えた。修飾キーは Usage 0xE0-0xE7 を1ビット×8、
# 続いて予約の定数Input（8ビット×1）、キー配列は Usage 0x00-0xFF を
# 8ビット×6で合計8バイト。report_length 8 は変更なし。
write_kbd_report_desc() {
  write_desc "$KBD_FUNC/report_desc" '\005\001\011\006\241\001\005\007\031\340\051\347\025\000\045\377\165\001\225\010\201\002\225\001\165\010\201\003\225\006\165\010\025\000\045\377\005\007\031\000\051\377\201\000\300'
}

# 相対座標マウスのHID記述子（生バイナリ）。6バイトreport:
#   [buttons(1)][dx_lo][dx_hi][dy_lo][dy_hi][wheel(1)]
# X/Yは-32767..32767の移動量（相対座標。issue #36）。
# bootマウスとの互換性のためusage/collection構成は従来通り保つ。
# （旧絶対座標版との互換は不要。desktop側とdaemon側を同時に更新する）
#
# 【issue #43】X/YのLogical Min/Maxは16ビットのデータ幅を持つ項目にする。
#   Logical Minimum: タグ 0x16（data 2バイト）+ 0x8001(-32767)
#   Logical Maximum: タグ 0x26（data 2バイト）+ 0x7FFF( 32767)
# 旧版は 0x15/0x25（data 1バイト）のタグだったため、ホストは後続バイトを
# 項目境界と誤認し、記述子全体が不正になった。またX/YのInputが
# 絶対座標（0x82）のままで、daemonが書く移動量（相対）と意味が
# 合っていなかった。相対座標 Input（0x06 = Data|Var|Relative）に修正。
write_mouse_report_desc() {
  write_desc "$MOUSE_FUNC/report_desc" '\005\001\011\002\241\001\011\001\241\000\005\011\031\001\051\005\165\001\225\005\201\002\225\001\165\003\201\003\005\001\011\060\011\061\026\001\200\046\377\177\165\020\225\002\201\006\011\070\025\201\045\177\165\010\225\001\201\006\300\300'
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