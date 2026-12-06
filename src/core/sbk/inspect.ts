// .sbk を「局面ごとの中身」として比べるための要約。ID の振り方や並び順が違っても、
// 同じ局面に同じ定跡手・コメント・評価値があれば同じとみなす。

import { Book } from "../book/book";
import { type SbkEval, type SbkFile, decodeEval } from "./codec";

export interface MoveSummary {
  usi: string;
  weight: number;
  mark: number;
  /** 次局面の SFEN ("" = 次局面なし) */
  next: string;
}

export interface StateSummary {
  sfen: string;
  /** 元ファイルでの番号 */
  id: number;
  root?: string;
  comment?: string;
  games: number;
  wonBlack: number;
  wonWhite: number;
  boardKey: string;
  handKey: string;
  evals: SbkEval[];
  moves: MoveSummary[];
}

export interface BookSummary {
  author?: string;
  description?: string;
  stateCount: number;
  moveCount: number;
  /** ルートから辿れない局面の数 (中身は比べられない) */
  unreachable: number;
  loadIssues: number;
  states: Map<string, StateSummary>;
}

const hex = (lo: number, hi: number, width: number) =>
  (BigInt(hi >>> 0) * 0x100000000n + BigInt(lo >>> 0)).toString(16).padStart(width, "0");

export function summarize(file: SbkFile): BookSummary {
  const book = Book.fromSbk(file);
  const states = new Map<string, StateSummary>();
  const sfens = new Map<number, string>();
  book.forEachPosition((state, board) => sfens.set(state, board.sfen()));
  const sfenOf = (s: number) => sfens.get(s)!;
  let unreachable = 0;
  for (let s = 0; s < file.stateCount; s++) {
    if (!sfens.has(s)) {
      unreachable++;
      continue;
    }
    const moves: MoveSummary[] = [];
    for (let k = file.movesStart[s]; k < file.movesStart[s + 1]; k++) {
      const t = file.moveNext[k];
      moves.push({
        usi: book.usiOf(s, k - file.movesStart[s]),
        weight: file.moveWeight[k],
        mark: file.moveMark[k],
        next: t >= 0 && sfens.has(t) ? sfenOf(t) : "",
      });
    }
    const sfen = sfenOf(s);
    states.set(sfen, {
      sfen,
      id: s,
      root: file.positions.get(s),
      comment: file.comments.get(s),
      games: file.games[s],
      wonBlack: file.wonBlack[s],
      wonWhite: file.wonWhite[s],
      boardKey: hex(file.boardKeyLo[s], file.boardKeyHi[s], 16),
      handKey: hex(file.handKey[s], 0, 8),
      evals: (file.evals.get(s) ?? []).map(decodeEval),
      moves,
    });
  }
  return {
    author: file.author,
    description: file.description,
    stateCount: file.stateCount,
    moveCount: file.moveCode.length,
    unreachable,
    loadIssues: book.loadIssues.length,
    states,
  };
}

export interface DiffOptions {
  /** BoardKey / HandKey の違いも報告する */
  keys?: boolean;
  /** 定跡手の並び順の違いも報告する */
  order?: boolean;
}

const evalText = (e: SbkEval) =>
  `${e.value} (深さ ${e.depth}/${e.selDepth}, ノード ${e.nodes}, 読み筋 "${e.variation}"${e.engineName !== undefined ? `, ${e.engineName}` : ""})`;

/** 2 つの .sbk の中身の違いを、人が読める行の配列で返す (空なら同じ)。 */
export function diffSummaries(a: BookSummary, b: BookSummary, opts: DiffOptions = {}): string[] {
  const out: string[] = [];
  if (a.author !== b.author) out.push(`作者: ${JSON.stringify(a.author)} → ${JSON.stringify(b.author)}`);
  if (a.description !== b.description) out.push(`説明: ${JSON.stringify(a.description)} → ${JSON.stringify(b.description)}`);
  if (a.unreachable !== b.unreachable) out.push(`ルートから辿れない局面: ${a.unreachable} → ${b.unreachable}`);
  for (const [sfen, x] of a.states) {
    const y = b.states.get(sfen);
    if (!y) {
      out.push(`局面が消えた: ${sfen}`);
      continue;
    }
    const where = `局面 ${sfen}`;
    if ((x.root ?? "") !== (y.root ?? "")) out.push(`${where}: ルート指定 ${JSON.stringify(x.root)} → ${JSON.stringify(y.root)}`);
    if ((x.comment ?? "") !== (y.comment ?? "")) {
      out.push(`${where}: コメント ${JSON.stringify(x.comment ?? "")} → ${JSON.stringify(y.comment ?? "")}`);
    }
    if (x.games !== y.games || x.wonBlack !== y.wonBlack || x.wonWhite !== y.wonWhite) {
      out.push(`${where}: 対局数/先手勝ち/後手勝ち ${x.games}/${x.wonBlack}/${x.wonWhite} → ${y.games}/${y.wonBlack}/${y.wonWhite}`);
    }
    if (opts.keys && (x.boardKey !== y.boardKey || x.handKey !== y.handKey)) {
      out.push(`${where}: ハッシュ ${x.boardKey}/${x.handKey} → ${y.boardKey}/${y.handKey}`);
    }
    const ex = x.evals.map(evalText).join(" | ");
    const ey = y.evals.map(evalText).join(" | ");
    if (ex !== ey) out.push(`${where}: 評価値 [${ex}] → [${ey}]`);
    const mx = new Map(x.moves.map((m) => [m.usi, m]));
    const my = new Map(y.moves.map((m) => [m.usi, m]));
    for (const [usi, m] of mx) {
      const n = my.get(usi);
      if (!n) {
        out.push(`${where}: 定跡手が消えた ${usi}`);
        continue;
      }
      if (m.weight !== n.weight) out.push(`${where}: ${usi} の重み ${m.weight} → ${n.weight}`);
      if (m.mark !== n.mark) out.push(`${where}: ${usi} の評価記号 ${m.mark} → ${n.mark}`);
      if (m.next !== n.next) out.push(`${where}: ${usi} の次局面 ${m.next || "(なし)"} → ${n.next || "(なし)"}`);
    }
    for (const usi of my.keys()) if (!mx.has(usi)) out.push(`${where}: 定跡手が増えた ${usi}`);
    if (opts.order) {
      const ox = x.moves.map((m) => m.usi).join(" ");
      const oy = y.moves.map((m) => m.usi).join(" ");
      if (ox !== oy) out.push(`${where}: 並び順 ${ox} → ${oy}`);
    }
  }
  for (const sfen of b.states.keys()) if (!a.states.has(sfen)) out.push(`局面が増えた: ${sfen}`);
  return out;
}
