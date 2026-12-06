import { describe, expect, it } from "vitest";
import { flipNameQuery, nameGroups, nameQueryLabel } from "../src/platform/nameQuery";

describe("対局者名の検索式 (KiriCompass と同じ記法)", () => {
  it("OR (|) で塊に分け、塊の中は かつ。空の塊は捨てる", () => {
    expect(nameGroups("b:Frieren w:Sora_Ginko OR -Frieren|x")).toEqual([
      [
        { negate: false, side: "b", text: "Frieren" },
        { negate: false, side: "w", text: "Sora_Ginko" },
      ],
      [{ negate: true, side: "", text: "Frieren" }],
      [{ negate: false, side: "", text: "x" }],
    ]);
    expect(nameGroups(" OR | ")).toEqual([]);
    // 大文字の B: / W: も同じ。名前の無い b: と、- だけはただの文字列
    expect(nameGroups("B:a -W:b b: -")).toEqual([
      [
        { negate: false, side: "b", text: "a" },
        { negate: true, side: "w", text: "b" },
        { negate: false, side: "", text: "b:" },
        { negate: false, side: "", text: "-" },
      ],
    ]);
  });

  it("札の文字", () => {
    expect(nameQueryLabel("b:Frieren w:Sora_Ginko")).toBe("先手 Frieren 後手 Sora_Ginko");
    expect(nameQueryLabel("Frieren -b:Frieren")).toBe("Frieren 先手 Frieren 以外");
    expect(nameQueryLabel("b:A|w:A")).toBe("先手 A または 後手 A");
  });

  it("先後反転: b: と w: を入れ替え、どちらか (接頭辞なし) はそのまま", () => {
    expect(flipNameQuery("b:Frieren -w:Sora_Ginko Kristall")).toBe("w:Frieren -b:Sora_Ginko Kristall");
    expect(flipNameQuery("B:a|W:b")).toBe("w:a OR b:b");
    expect(flipNameQuery("")).toBe("");
    expect(flipNameQuery(flipNameQuery("b:a w:b c"))).toBe("b:a w:b c");
  });
});
