// 定跡の名前の規則 (作業フォルダの settings/kiricanvas.json の naming。書いた人だけ使う)。
//
//   "{priority:3}_{side}_{name}"   → 100_b_角換わり.sbk = 優先度 100・先手番の局面だけ・名前「角換わり」
//
// - {priority} は数字 ({priority:3} なら 3 桁ちょうど)。小さいほど優先
// - {side} は b = 先手番の局面だけ / w = 後手番の局面だけ / x = 両方
// - {name} は残りの名前。ほかの文字はそのまま
// - 拡張子 (.sbk / .db / .ybb) を除いた名前全体に当てはめる。合わない名前からは何も読まない

import type { ExportSide } from "../formats/yaneExport";

/** 名前の規則の例 (<3桁優先度>_<b/w/x>_<名前>) */
export const EXAMPLE_NAMING = "{priority:3}_{side}_{name}";

export interface NamingRule {
  template: string;
  regex: RegExp;
  fields: Array<"priority" | "side" | "name">;
}

export interface NameInfo {
  priority: number | null;
  side: ExportSide | null;
  /** 手番の文字 (b / w / x) */
  sideLetter: "b" | "w" | "x" | null;
  name: string | null;
}

const SIDES: Record<string, ExportSide> = { b: "black", w: "white", x: "both" };

/** 規則を読む。読めなければ理由 (文字列) を返す */
export function parseNaming(template: string): NamingRule | string {
  const fields: NamingRule["fields"] = [];
  let source = "";
  let rest = template;
  while (rest) {
    const m = /^\{(priority|side|name)(?::(\d+))?\}/.exec(rest);
    if (m) {
      const field = m[1] as NamingRule["fields"][number];
      if (fields.includes(field)) return `{${field}} が 2 回あります`;
      if (m[2] && field !== "priority") return `桁数を付けられるのは {priority} だけです`;
      fields.push(field);
      if (field === "priority") source += m[2] ? `(\\d{${Number(m[2])}})` : "(\\d+)";
      else if (field === "side") source += "([bwx])";
      else source += "(.+)";
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest[0] === "{") return `読めない部分があります: ${rest.slice(0, rest.indexOf("}") + 1 || undefined)}`;
    source += rest[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    rest = rest.slice(1);
  }
  if (!fields.includes("priority") && !fields.includes("side")) return "{priority} か {side} を入れてください";
  return { template, regex: new RegExp(`^${source}$`), fields };
}

const stripExt = (fileName: string) => fileName.replace(/\.(sbk|db|ybb)$/i, "");

/** ファイルの名前 (フォルダを含まない) から優先度・手番を読む。合わなければ null */
export function readName(rule: NamingRule, fileName: string): NameInfo | null {
  const m = rule.regex.exec(stripExt(fileName));
  if (!m) return null;
  const info: NameInfo = { priority: null, side: null, sideLetter: null, name: null };
  rule.fields.forEach((f, i) => {
    const v = m[i + 1];
    if (f === "priority") info.priority = Number(v);
    else if (f === "side") {
      info.sideLetter = v as NameInfo["sideLetter"];
      info.side = SIDES[v];
    } else info.name = v;
  });
  return info;
}

/**
 * 一覧の並び: 優先度の小さい順、同じ優先度では b / w を x より先、そのあと名前。
 * 規則に合わないものは後ろに名前の順で。
 */
export function compareByName(a: { fileName: string; info: NameInfo | null }, b: { fileName: string; info: NameInfo | null }): number {
  if (!a.info || !b.info) return a.info ? -1 : b.info ? 1 : cmp(a.fileName, b.fileName);
  const pa = a.info.priority ?? Infinity;
  const pb = b.info.priority ?? Infinity;
  if (pa !== pb) return pa < pb ? -1 : 1;
  const ra = a.info.sideLetter === "x" ? 1 : 0;
  const rb = b.info.sideLetter === "x" ? 1 : 0;
  if (ra !== rb) return ra - rb;
  return cmp(a.fileName, b.fileName);
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
