// 作業フォルダの定跡をまとめて書き出す計画。名前の規則から手番を読み、同じ名前 (拡張子だけ替える) で書き出し先に置く。
// 優先度は名前に残るので、読む側はそのまま優先度の順に引ける。
//
// - 規則に合わない定跡・手番の無い定跡は書き出さない (一覧で知らせる)
// - 下のフォルダの定跡も書き出し先の直下に置く (直下だけを見るツールのため)。名前がぶつかるものは書き出さない

import type { ExportSide, YaneFormat } from "../formats/yaneExport";
import { type NamingRule, compareByName, readName } from "./naming";

export interface BatchItem {
  /** 作業フォルダからの相対パス */
  rel: string;
  /** 書き出すファイルの名前 */
  out: string;
  side: ExportSide;
  priority: number | null;
}

export interface BatchPlan {
  items: BatchItem[];
  /** 規則に合わない・手番が読めないので書き出さない */
  unnamed: string[];
  /** 書き出す名前がほかとぶつかるので書き出さない */
  collisions: string[];
}

const fileNameOf = (rel: string) => rel.split("/").pop()!;

export function planBatch(rels: readonly string[], rule: NamingRule, format: YaneFormat): BatchPlan {
  const named: Array<{ rel: string; fileName: string; info: NonNullable<ReturnType<typeof readName>> }> = [];
  const unnamed: string[] = [];
  for (const rel of rels) {
    const fileName = fileNameOf(rel);
    const info = readName(rule, fileName);
    if (info?.side) named.push({ rel, fileName, info });
    else unnamed.push(rel);
  }
  named.sort((a, b) => compareByName(a, b) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const outOf = (fileName: string) => `${fileName.replace(/\.sbk$/i, "")}.${format}`;
  const count = new Map<string, number>();
  for (const n of named) {
    const k = outOf(n.fileName).toLowerCase();
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  const items: BatchItem[] = [];
  const collisions: string[] = [];
  for (const n of named) {
    const out = outOf(n.fileName);
    if (count.get(out.toLowerCase())! > 1) collisions.push(n.rel);
    else items.push({ rel: n.rel, out, side: n.info.side!, priority: n.info.priority });
  }
  return { items, unnamed, collisions };
}

/** 書き出し先に、同じ名前のもう一方の形式 (.db と .ybb) が残っているもの (両方を引くツールでは古いものが混ざる) */
export function otherFormatLeftovers(items: readonly BatchItem[], format: YaneFormat, existing: readonly string[]): string[] {
  const other = format === "db" ? "ybb" : "db";
  const names = new Set(existing.map((n) => n.toLowerCase()));
  return items.map((i) => `${i.out.slice(0, -format.length - 1)}.${other}`).filter((n) => names.has(n.toLowerCase()));
}
