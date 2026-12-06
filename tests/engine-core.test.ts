import { describe, expect, it } from "vitest";
import { validatePv, pvText } from "../src/core/engine/pv";
import { displayEngineScore, formatScore, scoreValue, sideToMove, toBlackScore, MATE_VALUE } from "../src/core/engine/score";
import {
  duplicateProfile,
  emptyProfile,
  loadSettings,
  multipvName,
  newProfileId,
  normalizeValue,
  overriddenBy,
  profileFromInfo,
  researchProfiles,
  saveSettings,
  startupOptions,
} from "../src/core/engine/settings";
import type { EngineInfo, UsiOption } from "../src/core/engine/types";

const START = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -";
const AFTER_76 = "lnsgkgsnl/1r5b1/ppppppppp/9/9/2P6/PP1PPPPPP/1B5R1/LNSGKGSNL w -";

describe("評価値の視点", () => {
  it("先手番の値はそのまま、後手番は符号を反転する (0 は 0)", () => {
    expect(toBlackScore({ kind: "cp", value: 150 }, "b")).toEqual({ kind: "cp", value: 150 });
    expect(toBlackScore({ kind: "cp", value: 150 }, "w")).toEqual({ kind: "cp", value: -150 });
    expect(toBlackScore({ kind: "cp", value: 0 }, "w")).toEqual({ kind: "cp", value: 0 });
    expect(toBlackScore({ kind: "mate", plies: 7, win: true }, "w")).toEqual({ kind: "mate", plies: 7, win: false });
  });
  it("SFEN の手番を読む (手数の有無は問わない)", () => {
    expect(sideToMove(START)).toBe("b");
    expect(sideToMove(`${AFTER_76} 2`)).toBe("w");
    expect(sideToMove("broken")).toBe("b");
  });
  it("後手番の局面で後手が良い値は、表示では負になる", () => {
    const d = displayEngineScore({ kind: "cp", value: 150 }, AFTER_76)!;
    expect(d.text).toBe("-150");
    expect(d.blackValue).toBe(-150);
    // 並べ替え (指す側から見た値) はエンジンの値のまま
    expect(d.moverValue).toBe(150);
    expect(displayEngineScore(null, START)).toBeNull();
  });
  it("詰みの文字と数", () => {
    expect(formatScore({ kind: "mate", plies: 7, win: true })).toBe("詰 7");
    expect(formatScore({ kind: "mate", plies: 7, win: false })).toBe("-詰 7");
    expect(formatScore({ kind: "mate", plies: null, win: true })).toBe("詰");
    expect(formatScore({ kind: "cp", value: -1234 })).toBe("-1234");
    expect(formatScore({ kind: "cp", value: 30 }, "lower")).toBe("30↑");
    expect(formatScore({ kind: "cp", value: 30 }, "upper")).toBe("30↓");
    expect(scoreValue({ kind: "mate", plies: 7, win: true })).toBe(MATE_VALUE - 7);
    expect(scoreValue({ kind: "mate", plies: 3, win: false })).toBe(-(MATE_VALUE - 3));
    expect(scoreValue(null)).toBeNull();
    // 後手番で後手が詰ます → 先手から見ると負の詰み
    expect(displayEngineScore({ kind: "mate", plies: 5, win: true }, AFTER_76)!.text).toBe("-詰 5");
  });
});

describe("読み筋", () => {
  it("指せる所まで表記し、指せない手で切る", () => {
    const v = validatePv(START, ["7g7f", "3c3d", "2g2f"]);
    expect(v.cut).toBe(false);
    expect(v.usi).toEqual(["7g7f", "3c3d", "2g2f"]);
    expect(v.labels).toEqual(["▲７六歩", "△３四歩", "▲２六歩"]);
    const bad = validatePv(START, ["7g7f", "7g7f", "2g2f"]);
    expect(bad.cut).toBe(true);
    expect(bad.usi).toEqual(["7g7f"]);
    expect(validatePv(`${START} 1`, ["9z9z"]).cut).toBe(true);
    expect(validatePv("broken", ["7g7f"])).toEqual({ usi: [], labels: [], cut: true });
    expect(validatePv(START, [])).toEqual({ usi: [], labels: [], cut: false });
  });
  it("表示の手数を絞る", () => {
    expect(pvText(["a", "b", "c"], 2)).toBe("a b …");
    expect(pvText(["a", "b"])).toBe("a b");
  });
});

describe("エンジンの登録", () => {
  const info: EngineInfo = {
    name: "Yane 7",
    author: "y",
    options: [
      { name: "Threads", type: "spin", default: "4", min: 1, max: 512, vars: [] },
      { name: "USI_Hash", type: "spin", default: "16", min: 1, max: 32768, vars: [] },
      { name: "MultiPV", type: "spin", default: "1", min: 1, max: 800, vars: [] },
      { name: "USI_OwnBook", type: "check", default: "true", min: null, max: null, vars: [] },
      { name: "Style", type: "combo", default: "Normal", min: null, max: null, vars: ["Solid", "Normal"] },
      { name: "ClearHash", type: "button", default: null, min: null, max: null, vars: [] },
    ],
  };
  it("値を型に合わせる", () => {
    const spin = info.options[0];
    expect(normalizeValue(spin, " 9999 ")).toBe("512");
    expect(normalizeValue(spin, "0")).toBe("1");
    expect(normalizeValue(spin, "abc")).toBeNull();
    expect(normalizeValue(info.options[3], "false")).toBe("false");
    expect(normalizeValue(info.options[3], "yes")).toBeNull();
    expect(normalizeValue(info.options[4], "Risky")).toBeNull();
    expect(normalizeValue(info.options[4], "Solid")).toBe("Solid");
    expect(normalizeValue(info.options[5], "")).toBeNull();
    const str: UsiOption = { name: "EvalDir", type: "string", default: "eval", min: null, max: null, vars: [] };
    expect(normalizeValue(str, "my eval")).toBe("my eval");
  });
  it("起動時に送るもの: 変えた値 → USI_Ponder=false → MultiPV → OwnBook=false", () => {
    const p = profileFromInfo("/e/yane", info, null, "e1");
    expect(p.name).toBe("Yane 7");
    expect(p.label).toBe("Yane 7");
    p.values = { Threads: "8", USI_Hash: "1024", ClearHash: "" };
    p.multipv = 4;
    expect(startupOptions(p)).toEqual([
      ["Threads", "8"],
      ["USI_Hash", "1024"],
      ["USI_Ponder", "false"],
      ["MultiPV", "4"],
      ["USI_OwnBook", "false"],
    ]);
    p.ownBookOff = false;
    expect(startupOptions(p).some(([k]) => k === "USI_OwnBook")).toBe(false);
    // MultiPV を申告しないエンジンには送らない
    const q = profileFromInfo("/e/x", { ...info, options: info.options.filter((o) => o.name !== "MultiPV") }, null, "e2");
    expect(startupOptions(q).some(([k]) => k === "MultiPV")).toBe(false);
    expect(multipvName([{ name: "USI_MultiPV", type: "spin", default: "1", min: 1, max: 5, vars: [] }])).toBe("USI_MultiPV");
    expect(multipvName([])).toBeNull();
  });
  it("登録し直すと、まだある設定の値と表示名を残す。別の実行ファイルなら値は持ち越さない", () => {
    const prev = { ...emptyProfile("e1"), path: "/e/yane", label: "速い方", values: { Threads: "8", Gone: "1" }, multipv: 5 };
    const p = profileFromInfo("/e/yane", info, prev, "e1");
    expect(p.values).toEqual({ Threads: "8" });
    expect(p.multipv).toBe(5);
    expect(p.label).toBe("速い方");
    const r = profileFromInfo("/e/other", info, prev, "e1");
    expect(r.values).toEqual({});
    expect(r.label).toBe("速い方");
    expect(r.id).toBe("e1");
  });
  it("同じ実行ファイルを設定違いで複製し、表示名で見分ける", () => {
    const a = profileFromInfo("/e/yane", info, null, "e1");
    const b = duplicateProfile(a, [a]);
    expect(b.id).toBe("e2");
    expect(b.label).toBe("Yane 7 (2)");
    expect(b.path).toBe(a.path);
    const c = duplicateProfile(b, [a, b]);
    expect(c.label).toBe("Yane 7 (3)");
    expect(newProfileId([a, b, c])).toBe("e4");
    expect(newProfileId([])).toBe("e1");
  });
  it("フォルダの設定ファイルが上書きする設定を見つける (後のファイルが勝つ)", () => {
    const files = [
      { file: "engine_options.txt", entries: [{ name: "Threads", value: "4" }] },
      { file: "eval/eval_options.txt", entries: [{ name: "Threads", value: "2" }, { name: "FV_SCALE", value: "24" }] },
    ];
    expect(overriddenBy(files, "Threads")).toEqual({ name: "Threads", value: "2", file: "eval/eval_options.txt" });
    expect(overriddenBy(files, "USI_Hash")).toBeNull();
  });
  it("検討に使う登録は順に、最大 4 台", () => {
    const ps = ["e1", "e2", "e3", "e4", "e5"].map((id) => ({ ...profileFromInfo("/e/yane", info, null, id), label: id }));
    const s = { profiles: ps, research: ["e3", "e1", "none", "e3", "e2", "e4", "e5"] };
    expect(researchProfiles(s).map((p) => p.id)).toEqual(["e3", "e1", "e2", "e4"]);
  });
  it("この端末に覚える (壊れていれば既定。以前の 1 つだけの形からも移す)", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const p = { ...profileFromInfo("/e/yane", info, null, "e1"), multipv: 3, maxSeconds: 30 };
    const settings = { profiles: [p, duplicateProfile(p, [p])], research: ["e2", "e1"] };
    saveSettings(settings, storage);
    expect(loadSettings(storage)).toEqual(settings);
    store.set("kiricanvas.engines", JSON.stringify({ profiles: [{ path: "/e/yane", multipv: 99, maxSeconds: -1, declared: "x" }, { nopath: 1 }], research: ["zzz"] }));
    const l = loadSettings(storage);
    expect(l.profiles.length).toBe(1);
    expect(l.profiles[0].id).toBe("e1");
    expect(l.profiles[0].label).toBe("yane");
    expect(l.profiles[0].multipv).toBe(10);
    expect(l.profiles[0].maxSeconds).toBeNull();
    expect(l.profiles[0].declared).toEqual([]);
    // 検討に使う登録が無ければ 1 つ目を使う
    expect(l.research).toEqual(["e1"]);
    store.set("kiricanvas.engines", "{broken");
    expect(loadSettings(storage)).toEqual({ profiles: [], research: [] });
    // 以前の形
    store.delete("kiricanvas.engines");
    store.set("kiricanvas.engine", JSON.stringify({ path: "/e/old", name: "Old", multipv: 2 }));
    const m = loadSettings(storage);
    expect(m.profiles[0]).toMatchObject({ id: "e1", label: "Old", path: "/e/old", multipv: 2 });
    expect(m.research).toEqual(["e1"]);
    saveSettings(m, storage);
    expect(store.has("kiricanvas.engine")).toBe(false);
  });
});
