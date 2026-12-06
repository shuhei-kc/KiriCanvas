// KiriCanvas が .sbk に足す独自フィールド。ShogiGUI は知らないフィールドを読み飛ばす (要確認: SHOGIGUI_CHECK.md の 05)。
// 本体の指定と方針が既定 (最も短い出現) と違うときだけ書く。既定どおりなら何も書かないので、
// 開いてそのまま保存すると元のファイルとバイト単位で同じになる。

import { Reader, WIRE_VARINT, Writer } from "./wire";

/**
 * SBookState: 本体の指定 = 本体の親局面の Id (この局面の子を、その親から入る出現の下に並べる)。
 * その局面自身の Id は「指定なし」(どの開始局面のツリーでも、方針どおりの出現が本体)。docs/SBK_FORMAT.md の「KiriCanvas での扱い」。
 */
export const EXT_BODY_PARENT = 9001;
/** SBook: 本体の方針 (1 = 最も長い出現に合わせる)。0 / 無し = 最も短い出現 */
export const EXT_RULE = 9000;

/** タグ込みの生データが指定のフィールドの varint なら値、そうでなければ null。 */
export function readVarintField(raw: Uint8Array, field: number): number | null {
  const r = new Reader(raw);
  const tag = r.uint();
  if (Math.floor(tag / 8) !== field || (tag & 7) !== WIRE_VARINT) return null;
  return r.int32();
}

export function varintField(field: number, value: number): Uint8Array {
  const w = new Writer(16);
  w.tag(field, WIRE_VARINT);
  w.int32(value);
  return w.finish();
}
