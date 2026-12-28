#!/bin/sh
# pi-kvm インストールスクリプト。
# 冪等: 何度実行してもよい。既存の設定ファイル（/etc/pi-kvm.conf）は
# 絶対に上書きしない。
#
# 使い方:
#   sudo sh install.sh
#
# 配置先:
#   setup_hid.sh        /usr/local/lib/pi-kvm/setup_hid.sh
#   pi_kvm daemon       /usr/local/lib/pi-kvm/daemon/pi_kvm/
#   udevルール          /etc/udev/rules.d/99-pi-kvm.rules
#   Avahi定義           /etc/avahi/services/pi-kvm.service
#   systemd unit        /etc/systemd/system/pi-kvm-gadget.service
#                       /etc/systemd/system/pi-kvm.service
#   daemon設定           /etc/pi-kvm.conf（無いときだけ生成）
#
# 設定テンプレート生成（--print-config）はテスト・パイプラインから
# 直接呼び出せる。標準出力にテンプレートを出力するだけで、システムには
# 何も書き込まない。
set -eu

LIB_DIR="/usr/local/lib/pi-kvm"
CONF_PATH="/etc/pi-kvm.conf"

usage() {
  cat <<'EOF'
使い方: install.sh [--print-config] [--no-enable]

  --print-config  /etc/pi-kvm.conf の設定テンプレートを標準出力して終了する。
                  システムには一切変更を加えない。
  --no-enable     systemd の有効化・サービス起動をスキップする。
EOF
}

print_config_template() {
  src_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../pi/daemon" && pwd)
  cat "$src_dir/pi_kvm.conf.example"
}

# 実機のUDC名を検出する（issue #15）。
# /sys/class/udc/ にエントリが1つだけあればその名前、
# 0個でも複数でも空（検出不能）を返す。複数なら明示が必要。
detect_udc() {
  udc_dir=/sys/class/udc
  [ -d "$udc_dir" ] || return 0
  names=""
  n=0
  for d in "$udc_dir"/*; do
    [ -d "$d" ] || continue
    n=$((n + 1))
    names="$names $(basename "$d")"
  done
  if [ "$n" -eq 1 ]; then
    printf '%s' "${names# }"
  fi
}

# 実環境のUDC名で設定を生成する（issue #15）。
# テンプレートの udc_state_path を検出したUDC名に差し替える。
# 検出できない場合は空文字（daemonはSTATUS通知を行わない）にする。
# ※ --print-config はテンプレートそのままを出力する（テストで一致を確認）。
generate_config() {
  src_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../pi/daemon" && pwd)
  udc=$(detect_udc)
  if [ -n "$udc" ]; then
    state_path="/sys/class/udc/$udc/state"
    sed "s#\"udc_state_path\": \".*\"#\"udc_state_path\": \"$state_path\"#" \
      "$src_dir/pi_kvm.conf.example"
  else
    sed 's#"udc_state_path": ".*"#"udc_state_path": ""#' \
      "$src_dir/pi_kvm.conf.example"
    echo "# 注意: UDCを自動検出できませんでした（dwc2 overlay未有効化の可能性）。" \
      "# udc_state_path は空です。dwc2有効化後に実機名で設定してください" >&2
  fi
}

case "${1:-}" in
  --print-config)
    print_config_template
    exit 0
    ;;
  --no-enable)
    ENABLE=0
    ;;
  "")
    ENABLE=1
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

if [ "$(id -u)" -ne 0 ]; then
  echo "install.sh は root で実行してください（sudo sh install.sh）" >&2
  exit 1
fi

repo_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
gadget_dir="$repo_dir/pi/gadget"
daemon_dir="$repo_dir/pi/daemon"

if [ ! -f "$gadget_dir/setup_hid.sh" ] || [ ! -d "$daemon_dir/pi_kvm" ]; then
  echo "リポジトリのレイアウトが想定と異なります（pi/gadget, pi/daemon が必要）" >&2
  exit 1
fi

# --- ファイル配置（上書きされるのはプログラム本体のみ。設定は触らない） ---
mkdir -p "$LIB_DIR/daemon"
install -m 0755 "$gadget_dir/setup_hid.sh" "$LIB_DIR/setup_hid.sh"
# daemon 本体: 余計なファイル（テスト・キャッシュ）は置かない。
# 相対パスを維持して配置する。
for f in $(cd "$daemon_dir" && find pi_kvm -type f -name '*.py' ! -path '*__pycache__*'); do
  mkdir -p "$LIB_DIR/daemon/$(dirname "$f")"
  install -m 0644 "$daemon_dir/$f" "$LIB_DIR/daemon/$f"
done

install -m 0644 "$gadget_dir/99-pi-kvm.rules" /etc/udev/rules.d/99-pi-kvm.rules
install -m 0644 "$gadget_dir/pi-kvm.service.avahi" /etc/avahi/services/pi-kvm.service
install -m 0644 "$gadget_dir/pi-kvm-gadget.service" /etc/systemd/system/pi-kvm-gadget.service
install -m 0644 "$daemon_dir/pi-kvm.service" /etc/systemd/system/pi-kvm.service
chmod 0644 /etc/systemd/system/pi-kvm-gadget.service /etc/systemd/system/pi-kvm.service

# --- daemon 設定の生成（既存設定は絶対に上書きしない） ---
if [ ! -f "$CONF_PATH" ]; then
  generate_config > "$CONF_PATH"
  chmod 0600 "$CONF_PATH"
  echo "設定を生成しました: $CONF_PATH"
  echo ""
  echo "【重要】トークンを必ず設定してください:"
  echo "  1. 下記でランダムトークンを生成する:"
  echo "       openssl rand -hex 32"
  echo "  2. $CONF_PATH の token 行（token_file を使う場合は token_file 行）を編集し、"
  echo "     生成した文字列を設定する。"
  echo "  3. daemon 再起動: systemctl restart pi-kvm"
else
  echo "既存の設定 $CONF_PATH を残します（上書きしません）。"
fi

# --- udev / systemd / avahi の反映 ---
if [ "$ENABLE" -eq 1 ]; then
  udevadm control --reload 2>/dev/null || true
  udevadm trigger --subsystem-match=usb_gadget 2>/dev/null || true
  systemctl daemon-reload
  systemctl enable pi-kvm-gadget.service pi-kvm.service
  systemctl restart avahi-daemon 2>/dev/null || true
  echo "インストール完了。"
  echo "  gadget 構成:   systemctl start pi-kvm-gadget.service"
  echo "  daemon 起動:   systemctl start pi-kvm.service（トークン設定後）"
  echo "  状態確認:      $LIB_DIR/setup_hid.sh status"
else
  echo "配置のみ完了（サービス有効化はスキップ）。"
fi