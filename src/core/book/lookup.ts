// 読むだけの定跡 (閲覧定跡の .sbk 用)。局面を引いて、その手と、行き先の局面の評価値を見るのに要るものだけを持つ。
// 編集・保存に使うもの (元のバイト列・ShogiGUI のハッシュ・勝敗数・重み・本体の位置など) は持たない。
// Book.toLookup() で作る。索引と照合用の配列は Book のものをそのまま受け取るので、引いた結果は Book と同じになる。

import { type SbkFile, decodeEval, evalHead } from "../sbk/codec";
import { sbkMoveToUsi } from "../sbk/move";
import { Board } from "../shogi/board";
import type { PositionIndex } from "./positionIndex";

export class BookLookup {
  readonly stateCount: number;
  private readonly movesStart: Uint32Array;
  private readonly moveCode: Int32Array;
  private readonly moveNext: Int32Array;
  /** 局面に記録された最初の解析の評価値と深さ (hasEval が 1 の局面だけ)。解析の無い定跡では null */
  private readonly evalValue: Int32Array | null = null;
  private readonly evalDepth: Int32Array | null = null;
  private readonly hasEval: Uint8Array | null = null;
  /** 先頭だけでは読めなかった解析 (壊れた記録)。引いたときに、全部読むときと同じ失敗をさせる */
  private readonly oddEval = new Map<number, Uint8Array>();

  /** @internal Book.toLookup() から */
  constructor(
    file: SbkFile,
    private readonly index: PositionIndex,
    private readonly checkLo: Uint32Array,
    private readonly checkHi: Uint32Array,
    private readonly collisions: ReadonlyMap<string, number>,
  ) {
    this.stateCount = file.stateCount;
    this.movesStart = file.movesStart;
    this.moveCode = file.moveCode;
    this.moveNext = file.moveNext;
    if (file.evals.size) {
      const value = (this.evalValue = new Int32Array(file.stateCount));
      const depth = (this.evalDepth = new Int32Array(file.stateCount));
      const has = (this.hasEval = new Uint8Array(file.stateCount));
      const head = { value: 0, depth: 0 };
      for (const [state, list] of file.evals) {
        if (!list.length) continue;
        try {
          evalHead(list[0], head);
        } catch {
          // 写しを持つ (元のバイト列を指したままだと、ファイル全体が残る)
          this.oddEval.set(state, list[0].slice());
          continue;
        }
        value[state] = head.value;
        depth[state] = head.depth;
        has[state] = 1;
      }
    }
  }

  /** 局面の state (無ければ -1)。Book.findStateBySfen と同じ。 */
  findStateBySfen(sfen: string): number {
    const board = Board.fromSfen(sfen);
    const s = this.index.get(board.hashLo, board.hashHi);
    if (s < 0) return -1;
    if (this.checkLo[s] === board.checkLo && this.checkHi[s] === board.checkHi) return s;
    return this.collisions.size ? (this.collisions.get(board.sfen()) ?? -1) : -1;
  }

  moveCount(state: number): number {
    if (state < 0 || state >= this.stateCount) return 0;
    return this.movesStart[state + 1] - this.movesStart[state];
  }

  nextOf(state: number, i: number): number {
    return this.moveNext[this.movesStart[state] + i];
  }

  usiOf(state: number, i: number): string {
    return sbkMoveToUsi(this.moveCode[this.movesStart[state] + i]);
  }

  /** 局面に記録された最初の解析 (無ければ null)。 */
  firstEval(state: number): { value: number; depth: number } | null {
    if (state < 0 || state >= this.stateCount) return null;
    if (this.hasEval?.[state]) return { value: this.evalValue![state], depth: this.evalDepth![state] };
    const odd = this.oddEval.size ? this.oddEval.get(state) : undefined;
    return odd ? decodeEval(odd) : null;
  }
}
