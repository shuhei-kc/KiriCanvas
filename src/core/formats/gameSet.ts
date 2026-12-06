// 連続対局 (1 行 1 局の USI の棋譜) から定跡を作る。
//
//   startpos moves 7g7f 3c3d ...
//   position sfen <SFEN> moves ...
//
// - 対局の手はすべて足す。重み = その局面でその手を指した対局の数 (1 局の中で同じ枝を何度通っても 1)
// - どこまで開いて見せるかを「ルート 10% 則」で決める (makebook-gui と同じ): その局面を通った対局の数が、
//   ルートの対局の数 (= 対局の数) の 10% 未満の局面は、畳んで見せる (closed)。比率は仮で、引数で変えられる。
//   畳むのは表示だけで、定跡の中身は変えない
// - 開始局面は最初の対局のもの。開始局面が違う行と、指せない手より先は使わない (数を返す)

import { Book } from "../book/book";
import { AddMove } from "../book/commands";
import { Position } from "tsshogi";
import { HIRATE_SFEN } from "../shogi/board";

export interface GameSetResult {
  book: Book;
  /** 使った対局の数 */
  games: number;
  /** 開始局面が違う・読めない行の数 */
  skipped: number;
  /** 開いて見せるのに要る対局の数 (ルートの対局の数 × 比率、切り上げ) */
  threshold: number;
  moves: number;
  /** 指せない手が出てきて、そこで打ち切った対局の数 */
  illegal: number;
  /** 畳んで見せる局面 (ルート 10% 則) */
  closed: number[];
}

const MOVE = /^(?:[1-9][a-i][1-9][a-i]\+?|[PLNSGBR]\*[1-9][a-i])$/;

/** 1 行を開始局面と指し手に分ける。読めなければ null */
export function parseGameLine(line: string): { sfen: string; moves: string[] } | null {
  let t = line.trim();
  if (!t) return null;
  if (t.startsWith("position ")) t = t.slice(9).trim();
  let sfen: string;
  let rest: string;
  if (t.startsWith("startpos")) {
    sfen = `${HIRATE_SFEN} 1`;
    rest = t.slice(8).trim();
  } else if (t.startsWith("sfen ")) {
    const i = t.indexOf(" moves");
    sfen = (i < 0 ? t.slice(5) : t.slice(5, i)).trim();
    rest = i < 0 ? "" : t.slice(i).trim();
  } else return null;
  const moves = rest.startsWith("moves") ? rest.slice(5).trim().split(/\s+/).filter(Boolean) : [];
  return { sfen, moves };
}

const mainOf = (sfen: string) => sfen.trim().split(/\s+/).slice(0, 3).join(" ");

export function buildFromGames(text: string, opts: { ratio?: number } = {}): GameSetResult {
  const ratio = opts.ratio ?? 0.1;
  const games: string[][] = [];
  let rootSfen: string | null = null;
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const g = parseGameLine(line);
    if (!g) {
      skipped++;
      continue;
    }
    if (rootSfen === null) rootSfen = g.sfen;
    if (mainOf(g.sfen) !== mainOf(rootSfen)) {
      skipped++;
      continue;
    }
    // 指し手として読めない語より先は使わない
    const k = g.moves.findIndex((m) => !MOVE.test(m));
    games.push(k < 0 ? g.moves : g.moves.slice(0, k));
  }
  const start = rootSfen ?? `${HIRATE_SFEN} 1`;
  const book = Book.create(start);
  const root = book.roots[0];
  const threshold = Math.max(1, Math.ceil(games.length * ratio - 1e-9));
  let moves = 0;
  let illegal = 0;
  // 局面ごとの、そこを通った対局の数 (1 局の中で何度通っても 1)
  const reached = new Map<number, number>();
  const bump = (state: number, seen: Set<number>) => {
    if (seen.has(state)) return;
    seen.add(state);
    reached.set(state, (reached.get(state) ?? 0) + 1);
  };
  for (const g of games) {
    const position = Position.newBySFEN(start)!;
    let state = root;
    const seenStates = new Set<number>();
    const seenEdges = new Set<string>();
    bump(state, seenStates);
    for (const usi of g) {
      // tsshogi で合法手か確かめる (王手放置・打ち歩詰め・二歩など)。盤は進めるだけなので速い
      const move = position.createMoveByUSI(usi);
      if (!move || !position.isValidMove(move)) {
        illegal++;
        break;
      }
      let i = book.findMove(state, usi);
      if (i < 0) {
        try {
          new AddMove(state, usi, { weight: 0, validate: false }).apply(book);
        } catch {
          illegal++;
          break;
        }
        moves++;
        i = book.findMove(state, usi);
      }
      const key = `${state} ${usi}`;
      if (!seenEdges.has(key)) {
        seenEdges.add(key);
        const rec = book.move(state, i);
        book.replaceMove(state, i, { ...rec, weight: rec.weight + 1 });
      }
      position.doMove(move, { ignoreValidation: true });
      state = book.nextOf(state, i);
      bump(state, seenStates);
    }
  }
  // 畳んで見せる局面: 通った対局が閾値に届かず、先に手がある局面
  const closed: number[] = [];
  for (const [state, n] of reached) if (n < threshold && book.moveCount(state) > 0) closed.push(state);
  return { book, games: games.length, skipped, threshold, moves, illegal, closed };
}
