/**
 * mDNS（DNS-SD）によるPiデモンの発見（issue #6）。
 *
 * Pi側はAvahiで _pi-kvm._tcp サービスを公開している（pi/gadget/pi-kvm.service.avahi）。
 * メイン機では `avahi-browse -t -r -p _pi-kvm._tcp` を実行し、出力を解析して
 * 接続先ホストとポートを取り出す。コマンド実行は注入可能にしてあり、
 * 解析処理のみを単体テストできる。
 */

import { execFile } from "child_process";

export interface DiscoveredHost {
  /** サービス名（Avahiのinstance名）。 */
  name: string;
  /** 接続先ホスト名またはIPアドレス。 */
  address: string;
  /** ポート番号。 */
  port: number;
}

/** Avahiのサービス名。 */
export const SERVICE_NAME = "_pi-kvm._tcp";

/** avahi-browseのstdoutを行ごとに解析する。解析できる行が0件なら空配列。 */
export function parseBrowseOutput(output: string): DiscoveredHost[] {
  const hosts: DiscoveredHost[] = [];
  for (const line of output.split("\n")) {
    // 解決済みエントリ行の形式:
    // ;eth0;resolve;hostname;_pi-kvm._tcp;local;192.168.1.42;8765
    // （先頭に +/= などの種別記号が付く場合がある）
    const fields = line.split(";");
    if (fields.length < 7) {
      continue;
    }
    const kind = fields[0].trim();
    if (kind !== "+" && kind !== "=" && kind !== "-") {
      continue;
    }
    const iface = fields[1].trim();
    if (iface === "") {
      continue;
    }
    const name = fields[3].trim();
    const service = fields[4].trim();
    const address = fields[6].trim();
    const port = Number.parseInt(fields[7]?.trim() ?? "", 10);
    if (service !== SERVICE_NAME || name === "" || address === "" || !Number.isFinite(port)) {
      continue;
    }
    hosts.push({ name, address, port });
  }
  return hosts;
}

/** execFileを包む接口（テストではスタブを注入する）。 */
export type ExecFileFn = (
  file: string,
  args: string[],
  callback: (error: Error | null, stdout: string) => void,
) => void;

const DEFAULT_TIMEOUT_MS = 5000;

/**
 * avahi-browseで _pi-kvm._tcp サービスを検索する。
 * avahi-browse未インストールやタイムアウト時は空配列を返す（UIでは手入力を促す）。
 */
export function discoverHosts(
  exec: ExecFileFn = (file, args, callback) => {
    execFile(file, args, { timeout: DEFAULT_TIMEOUT_MS }, (error, stdout) => {
      callback(error, typeof stdout === "string" ? stdout : "");
    });
  },
): Promise<DiscoveredHost[]> {
  return new Promise((resolve) => {
    exec("avahi-browse", ["-t", "-r", "-p", SERVICE_NAME], (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      resolve(parseBrowseOutput(stdout));
    });
  });
}