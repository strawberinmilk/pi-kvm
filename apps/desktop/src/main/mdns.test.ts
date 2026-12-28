/**
 * mDNS発見（parseBrowseOutput / discoverHosts）の単体テスト（issue #6）。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseBrowseOutput, discoverHosts, type ExecFileFn } from "./mdns.js";

describe("parseBrowseOutput", () => {
  it("解決済み行からホスト名・アドレス・ポートを取り出す", () => {
    const output = [
      "=;eth0;resolve;raspberrypi;_pi-kvm._tcp;local;192.168.1.42;8765",
    ].join("\n");
    const hosts = parseBrowseOutput(output);
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].name, "raspberrypi");
    assert.equal(hosts[0].address, "192.168.1.42");
    assert.equal(hosts[0].port, 8765);
  });

  it("+および-の種別記号付き行も解析する", () => {
    const output = [
      "+;wlan0;resolve;pi-zero;_pi-kvm._tcp;local;10.0.0.5;8765",
      "-;wlan0;resolve;old-pi;_pi-kvm._tcp;local;10.0.0.6;8765",
    ].join("\n");
    const hosts = parseBrowseOutput(output);
    assert.equal(hosts.length, 2);
    assert.deepEqual(hosts.map((h) => h.address), ["10.0.0.5", "10.0.0.6"]);
  });

  it("他のサービスや壊れた行は無視する", () => {
    const output = [
      "=;eth0;resolve;printer;_ipp._tcp;local;192.168.1.9;631", // 別サービス
      "garbage line without semicolons",
      ";eth0;resolve;no-kind;_pi-kvm._tcp;local;192.168.1.1;8765", // 種別記号なし
      "=;eth0;resolve;broken;_pi-kvm._tcp;local;;8765", // ポート欠損
      "=;eth0;resolve;ok;_pi-kvm._tcp;local;192.168.1.42;8765", // 正常
    ].join("\n");
    const hosts = parseBrowseOutput(output);
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].address, "192.168.1.42");
  });

  it("空文字列や余白のみの出力では空配列", () => {
    assert.deepEqual(parseBrowseOutput(""), []);
    assert.deepEqual(parseBrowseOutput("   \n  "), []);
  });

  it("先頭・末尾の空白を trimming する", () => {
    const output = "  =; eth0 ;resolve; raspberrypi ;_pi-kvm._tcp;local; 192.168.1.42 ; 8765  ";
    const hosts = parseBrowseOutput(output);
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].name, "raspberrypi");
    assert.equal(hosts[0].address, "192.168.1.42");
    assert.equal(hosts[0].port, 8765);
  });
});

describe("discoverHosts", () => {
  const validOutput = "=;eth0;resolve;raspberrypi;_pi-kvm._tcp;local;192.168.1.42;8765\n";

  it("コマンドが成功すれば発見結果を返す", async () => {
    const exec: ExecFileFn = (_file, _args, callback) => {
      callback(null, validOutput);
    };
    const hosts = await discoverHosts(exec);
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].port, 8765);
  });

  it("コマンド失敗（未インストール等）では空配列", async () => {
    const exec: ExecFileFn = (_file, _args, callback) => {
      callback(new Error("avahi-browse: command not found"), "");
    };
    const hosts = await discoverHosts(exec);
    assert.deepEqual(hosts, []);
  });

  it("正しいコマンドと引数でavahi-browseを呼ぶ", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const exec: ExecFileFn = (file, args, callback) => {
      calls.push({ file, args });
      callback(null, validOutput);
    };
    await discoverHosts(exec);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "avahi-browse");
    assert.deepEqual(calls[0].args, ["-t", "-r", "-p", "_pi-kvm._tcp"]);
  });
});