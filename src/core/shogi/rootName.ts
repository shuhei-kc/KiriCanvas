// 開始局面の名前 (ツリーの開始局面を切り替える一覧に出す)。

import { InitialPositionSFEN } from "tsshogi";

const NAMES: Array<[string, string]> = [
  [InitialPositionSFEN.STANDARD, "平手"],
  [InitialPositionSFEN.HANDICAP_LANCE, "香落ち"],
  [InitialPositionSFEN.HANDICAP_RIGHT_LANCE, "右香落ち"],
  [InitialPositionSFEN.HANDICAP_BISHOP, "角落ち"],
  [InitialPositionSFEN.HANDICAP_ROOK, "飛車落ち"],
  [InitialPositionSFEN.HANDICAP_ROOK_LANCE, "飛香落ち"],
  [InitialPositionSFEN.HANDICAP_2PIECES, "二枚落ち"],
  [InitialPositionSFEN.HANDICAP_4PIECES, "四枚落ち"],
  [InitialPositionSFEN.HANDICAP_6PIECES, "六枚落ち"],
  [InitialPositionSFEN.HANDICAP_8PIECES, "八枚落ち"],
  [InitialPositionSFEN.HANDICAP_10PIECES, "十枚落ち"],
];

const main = (sfen: string) => sfen.trim().split(/\s+/).slice(0, 3).join(" ");
const byMain = new Map(NAMES.map(([sfen, name]) => [main(sfen), name]));

/** 平手・駒落ちならその名前、ほかは「途中局面 (n 手目)」 */
export function rootName(sfen: string): string {
  const named = byMain.get(main(sfen));
  if (named) return named;
  const ply = Number(sfen.trim().split(/\s+/)[3]);
  return Number.isFinite(ply) && ply > 1 ? `途中局面 (${ply} 手目)` : "途中局面";
}
