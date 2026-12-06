// 作業フォルダ: 名前の規則・設定ファイル・まとめて書き出す計画。

import { describe, expect, it } from "vitest";
import { otherFormatLeftovers, planBatch } from "../src/core/workFolder/batch";
import { EXAMPLE_NAMING, type NamingRule, compareByName, parseNaming, readName } from "../src/core/workFolder/naming";
import { DEFAULT_SETTINGS, isInsidePath, loadSettings, saveSettings } from "../src/core/workFolder/settings";

const rule = (t: string) => parseNaming(t) as NamingRule;

describe("名前の規則", () => {
  it("KiriCadence の規則: 3 桁の優先度・b / w / x・名前", () => {
    const r = rule(EXAMPLE_NAMING);
    expect(readName(r, "100_b_角換わり.sbk")).toEqual({ priority: 100, side: "black", sideLetter: "b", name: "角換わり" });
    expect(readName(r, "000_w_absolute.db")?.side).toBe("white");
    expect(readName(r, "900_x_peta_1501.ybb")).toMatchObject({ priority: 900, side: "both", name: "peta_1501" });
    // 3 桁ちょうど・小文字だけ (KiriCadence の FILE_PATTERN と同じ)
    expect(readName(r, "10_b_a.sbk")).toBeNull();
    expect(readName(r, "1000_b_a.sbk")).toBeNull();
    expect(readName(r, "100_B_a.sbk")).toBeNull();
    expect(readName(r, "my-book.sbk")).toBeNull();
  });

  it("ほかの書き方", () => {
    expect(readName(rule("{side}-{name}"), "w-相掛かり.sbk")).toMatchObject({ priority: null, side: "white", name: "相掛かり" });
    expect(readName(rule("{name}.{priority}"), "角換わり.5.sbk")).toMatchObject({ priority: 5, side: null, name: "角換わり" });
    // 正規表現の文字はそのまま
    expect(readName(rule("({priority})_{name}"), "(12)_a.sbk")?.priority).toBe(12);
    expect(readName(rule("({priority})_{name}"), "12_a.sbk")).toBeNull();
  });

  it("読めない規則は理由を返す", () => {
    expect(typeof parseNaming("{name}")).toBe("string");
    expect(typeof parseNaming("{side}_{side}")).toBe("string");
    expect(typeof parseNaming("{side:2}")).toBe("string");
    expect(typeof parseNaming("{prio}_{side}")).toBe("string");
  });

  it("並びは KiriCadence が引く順 (優先度・b/w を x より先・名前)。合わないものは後ろ", () => {
    const r = rule(EXAMPLE_NAMING);
    const names = ["100_x_a.sbk", "zz.sbk", "100_w_b.sbk", "050_x_c.sbk", "100_b_c.sbk", "aa.sbk"];
    const sorted = names.map((fileName) => ({ fileName, info: readName(r, fileName) })).sort(compareByName);
    expect(sorted.map((x) => x.fileName)).toEqual(["050_x_c.sbk", "100_b_c.sbk", "100_w_b.sbk", "100_x_a.sbk", "aa.sbk", "zz.sbk"]);
  });
});

describe("設定ファイル", () => {
  it("無ければ既定値", () => {
    expect(loadSettings(null)).toEqual({ settings: DEFAULT_SETTINGS, raw: {}, problems: [] });
  });

  it("読めるところだけ読み、読めないところは既定値と理由", () => {
    const r = loadSettings(JSON.stringify({ naming: EXAMPLE_NAMING, export: { dir: "../外", format: "zip", unknownDepth: -1, depthOverride: 1.5 } }));
    expect(r.settings).toEqual({ ...DEFAULT_SETTINGS, naming: EXAMPLE_NAMING });
    expect(r.problems).toHaveLength(4);
    // 深さ: 分からない手の既定は 32、上書きは null (しない)
    expect(DEFAULT_SETTINGS.unknownDepth).toBe(32);
    expect(loadSettings(JSON.stringify({ export: { unknownDepth: 478, depthOverride: 478 } })).settings).toMatchObject({ unknownDepth: 478, depthOverride: 478 });
    expect(loadSettings(JSON.stringify({ export: { depthOverride: null } })).settings.depthOverride).toBeNull();
    expect(loadSettings("{ 壊れた").problems).toHaveLength(1);
    expect(loadSettings("[]").problems).toHaveLength(1);
  });

  it("書き直しても知らない項目は残す", () => {
    const text = JSON.stringify({ naming: "{side}_{name}", references: ["参照/a.ybb"], export: { dir: "out", side: "black" } });
    const { settings, raw } = loadSettings(text);
    expect(settings.exportDir).toBe("out");
    const back = JSON.parse(saveSettings(raw, { ...settings, naming: null, exportFormat: "ybb" }));
    expect(back).toEqual({ references: ["参照/a.ybb"], export: { dir: "out", side: "black", format: "ybb", unknownDepth: 32, depthOverride: null } });
  });

  it("作業フォルダの中のパスか", () => {
    expect(isInsidePath("書き出し")).toBe(true);
    expect(isInsidePath("out/kc")).toBe(true);
    expect(isInsidePath("")).toBe(false);
    expect(isInsidePath("../out")).toBe(false);
    expect(isInsidePath("/abs")).toBe(false);
    expect(isInsidePath("C:\\out")).toBe(false);
  });
});

describe("まとめて書き出す計画", () => {
  const r = rule(EXAMPLE_NAMING);

  it("名前から手番を読み、同じ名前で書き出す。合わないもの・ぶつかるものは書き出さない", () => {
    const plan = planBatch(["100_x_a.sbk", "相掛かり/200_w_相掛かり.sbk", "050_b_角換わり.sbk", "メモ.sbk", "古い/100_x_a.sbk", "300_手番なし.sbk"], r, "db");
    expect(plan.items).toEqual([
      { rel: "050_b_角換わり.sbk", out: "050_b_角換わり.db", side: "black", priority: 50 },
      { rel: "相掛かり/200_w_相掛かり.sbk", out: "200_w_相掛かり.db", side: "white", priority: 200 },
    ]);
    expect(plan.collisions).toEqual(["100_x_a.sbk", "古い/100_x_a.sbk"]);
    expect(plan.unnamed).toEqual(["メモ.sbk", "300_手番なし.sbk"]);
  });

  it("手番の無い規則では書き出すものが無い", () => {
    const plan = planBatch(["5_a.sbk"], rule("{priority}_{name}"), "ybb");
    expect(plan.items).toEqual([]);
    expect(plan.unnamed).toEqual(["5_a.sbk"]);
  });

  it("書き出し先に残っているもう一方の形式", () => {
    const plan = planBatch(["100_b_a.sbk", "200_x_b.sbk"], r, "ybb");
    expect(otherFormatLeftovers(plan.items, "ybb", ["100_b_a.db", "100_b_a.ybb", "x.db"])).toEqual(["100_b_a.db"]);
  });
});
