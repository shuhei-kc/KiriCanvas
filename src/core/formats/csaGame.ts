// 追従のツールから受け取る CSA の棋譜: バイト列を行ごとに文字にし、開始局面・本譜・コメントにする。
// 対局サーバーの棋譜は、指し手は ASCII でも、コメントの文字コードが対局者 (プログラム) ごとに違うことがある
// (同じファイルの中で UTF-8 と EUC-JP が混ざる)。なので行ごとに見る。

import { type Record, importCSA, reverseColor } from "tsshogi";
import { type GameEnd, endOfSpecialMove } from "./gameEnd";

export interface CsaGame {
  /** 開始局面の SFEN */
  startSfen: string;
  /** 本譜 (USI)。投了などの特別な手は入らない */
  moves: string[];
  /** コメント (開始局面からの手順を空白でつないだ鍵 → コメント。読み込んだままで、前例の棋譜と同じ形)。投了などのコメントは、その前の局面に付く */
  comments: Map<string, string>;
  /** 終局 (`%TORYO` などの手。無ければ null。ShogiHome と同じで、対局サーバーの `'summary:` は読まない) */
  end: GameEnd | null;
}

const ENCODINGS = ["utf-8", "euc-jp", "shift_jis"] as const;
const decoders = new Map<string, TextDecoder>();
function decoder(label: string, fatal: boolean): TextDecoder {
  const key = `${label}:${fatal}`;
  let d = decoders.get(key);
  if (!d) decoders.set(key, (d = new TextDecoder(label, { fatal })));
  return d;
}

/** 1 行を文字にする: UTF-8 → EUC-JP → Shift_JIS の順に、読めた最初のもの (どれでも読めなければ UTF-8 で読める所だけ) */
function decodeLine(line: Uint8Array): string {
  for (const label of ENCODINGS) {
    try {
      return decoder(label, true).decode(line);
    } catch {
      // 次の文字コードで読む
    }
  }
  return decoder("utf-8", false).decode(line);
}

/** バイト列を、行ごとに文字コードを見て文字にする */
export function decodeCsaBytes(bytes: Uint8Array): string {
  const lines: string[] = [];
  let from = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0x0a) continue;
    const end = i > from && bytes[i - 1] === 0x0d ? i - 1 : i;
    lines.push(decodeLine(bytes.subarray(from, end)));
    from = i + 1;
  }
  return lines.join("\n");
}

/** CSA の棋譜を読む (本譜だけ)。読めなければ null */
export function parseCsaGame(text: string): CsaGame | null {
  let record: Record | Error;
  try {
    record = importCSA(text);
  } catch {
    return null;
  }
  if (record instanceof Error) return null;
  // 局面の行が 1 つも無いもの (棋譜でない文字) は、駒の無い盤として読めてしまう
  if (record.initialPosition.sfen.startsWith("9/9/9/9/9/9/9/9/9 ")) return null;
  const moves: string[] = [];
  const comments = new Map<string, string>();
  const put = (comment: string) => {
    const t = comment.trim();
    if (!t) return;
    const key = moves.join(" ");
    const old = comments.get(key);
    comments.set(key, old ? `${old}\n${t}` : t);
  };
  put(record.first.comment);
  let end: GameEnd | null = null;
  let turn = record.initialPosition.color;
  for (let node = record.first.next; node; node = node.next) {
    const mv = node.move;
    if ("usi" in mv) moves.push(mv.usi);
    put(node.comment);
    if (!("usi" in mv)) {
      end = endOfSpecialMove(mv, turn);
      break;
    }
    turn = reverseColor(turn);
  }
  return { startSfen: record.initialPosition.sfen, moves, comments, end };
}
