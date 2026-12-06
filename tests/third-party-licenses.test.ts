// 配布物に同梱するライセンスの一覧 (tools/third-party-licenses.ts)。Rust の分 (cargo metadata) は CI の Rust のジョブで確かめる。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fallbackText, licenseFiles, npmNotice, packageOfModule, renderAll, renderNotices, type Notice } from "../tools/third-party-licenses";

describe("packageOfModule", () => {
  it("node_modules の中なら、そのパッケージ (スコープ付き・入れ子も)", () => {
    expect(packageOfModule("/w/node_modules/vue/dist/vue.runtime.esm-bundler.js")).toBe("vue");
    expect(packageOfModule("/w/node_modules/@vue/runtime-dom/dist/runtime-dom.esm-bundler.js")).toBe("@vue/runtime-dom");
    expect(packageOfModule("/w/node_modules/a/node_modules/@b/c/index.js?v=1")).toBe("@b/c");
    expect(packageOfModule("C:\\w\\node_modules\\tsshogi\\dist\\index.js")).toBe("tsshogi");
  });
  it("道具が差し込む補助コードは、その道具", () => {
    expect(packageOfModule("\0vite/modulepreload-polyfill.js")).toBe("vite");
    expect(packageOfModule("\0rolldown/runtime.js")).toBe("rolldown");
    expect(packageOfModule("\0plugin-vue:export-helper")).toBe("@vitejs/plugin-vue");
  });
  it("自分のソースは null", () => {
    expect(packageOfModule("/w/src/App.vue?vue&type=style&index=0&scoped=1&lang.css")).toBeNull();
    expect(packageOfModule("/w/index.html")).toBeNull();
  });
});

describe("fallbackText", () => {
  it("選べるなら MIT。著作者を入れる", () => {
    const t = fallbackText("Apache-2.0 OR MIT", "Jane Doe")!;
    expect(t.text).toMatch(/^MIT License/);
    expect(t.text).toContain("Copyright (c) Jane Doe");
    expect(t.text).not.toMatch(/<year>|<copyright holders>/);
  });
  it("古い書き方 (MIT/Apache-2.0) や括弧も読む", () => {
    expect(fallbackText("MIT/Apache-2.0", "x")!.text).toMatch(/^MIT License/);
    expect(fallbackText("(BSD-3-Clause)", "x")!.text).toContain("Copyright (c) x");
  });
  it("Zlib は著作権の行を前に足す", () => {
    expect(fallbackText("Zlib", "x")!.text).toMatch(/^Copyright \(c\) x\n\n/);
  });
  it("AND を含む式・知らないライセンスは null (エラーにする側に回す)", () => {
    expect(fallbackText("MIT AND Unicode-3.0", "x")).toBeNull();
    expect(fallbackText("Unicode-3.0", "x")).toBeNull();
    expect(fallbackText("", "x")).toBeNull();
  });
});

describe("licenseFiles", () => {
  it("ライセンスのファイルだけを、名前の順に。道具が同梱した依存の分は切る", () => {
    const dir = mkdtempSync(join(tmpdir(), "kc-lic-"));
    try {
      writeFileSync(join(dir, "README.md"), "readme");
      writeFileSync(join(dir, "LICENSE-MIT"), "MIT text\r\n");
      writeFileSync(join(dir, "LICENSE.md"), "own text  \n\n# Licenses of bundled dependencies\n\nother");
      writeFileSync(join(dir, "NOTICE"), "notice");
      expect(licenseFiles(dir)).toEqual([
        { file: "LICENSE-MIT", text: "MIT text" },
        { file: "LICENSE.md", text: "own text" },
        { file: "NOTICE", text: "notice" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const notice = (name: string, text: string | null): Notice => ({
  name,
  version: "1.0.0",
  license: "MIT",
  source: `https://example.com/${name}`,
  texts: text === null ? [] : [{ file: "LICENSE", text }],
});

describe("renderNotices", () => {
  it("一覧を名前の順に出し、同じ本文は 1 回だけ (使うパッケージを添える)", () => {
    const out = renderNotices("テスト", [notice("b", "same\ntext"), notice("a", "same  text"), notice("c", "other")]);
    expect(out).toContain("テスト (3)");
    expect(out.indexOf("a 1.0.0  [MIT]  https://example.com/a")).toBeLessThan(out.indexOf("b 1.0.0  [MIT]"));
    expect(out).toContain("LICENSE: a 1.0.0, b 1.0.0\n");
    expect(out.split("same").length - 1).toBe(1);
    expect(out).toContain("LICENSE: c 1.0.0\n");
  });
  it("本文を用意できないパッケージがあればエラー", () => {
    expect(() => renderNotices("テスト", [notice("a", "x"), notice("b", null)])).toThrow(/b 1\.0\.0/);
  });
});

describe("npmNotice・renderAll", () => {
  it("入っているパッケージから、版・ソース・本文を取る", () => {
    const n = npmNotice("vue");
    expect(n.license).toBe("MIT");
    expect(n.source).toMatch(/^https:\/\/www\.npmjs\.com\/package\/vue\/v\/\d/);
    expect(n.texts.length).toBeGreaterThan(0);
  });
  it("KiriCanvas 自身・フォント・パッケージの順。Rust の分はデスクトップ版のときだけ", () => {
    const web = renderAll([notice("a", "x")], null);
    const i = ["MIT License", "OFL-BIZUDGothic.txt", "画面 (JavaScript) に含むパッケージ (1)"].map((s) => web.indexOf(s));
    expect(i.every((v) => v >= 0)).toBe(true);
    expect([...i].sort((p, q) => p - q)).toEqual(i);
    expect(web).not.toContain("デスクトップ版");
    const desktop = renderAll([notice("a", "x")], { target: "x86_64-pc-windows-msvc", notices: [notice("r", "y")] });
    expect(desktop).toContain("デスクトップ版 (Rust, x86_64-pc-windows-msvc) に含むクレート (1)");
  });
});
