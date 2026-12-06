// 定跡の本体。.sbk と同じく「局面 (state) + 次局面を指す指し手」のグラフで持つ。
// 同じ局面は 1 つの state にまとまる (局面ハッシュの索引で合流を見つける)。
//
// 読み込んだ .sbk の配列は書き換えず、変更した局面の指し手だけを
// movesOverride に持つ (100 万局面の定跡でも読み込みを軽くするため)。
// 変更は commands.ts のコマンド経由で行い、Undo できるようにする。

import { type SbkFile, decodeSbk } from "../sbk/codec";
import { EXT_BODY_PARENT, EXT_RULE, readVarintField } from "../sbk/ext";
import { applySbkMove, encodeSbkMove, sbkMoveToUsi } from "../sbk/move";
import { Board, HIRATE_SFEN, MoveError } from "../shogi/board";
import { BookLookup } from "./lookup";
import { PositionIndex } from "./positionIndex";
import { type BodyRule, computeBodies } from "./unfold";

export interface MoveRec {
  /** .sbk の指し手コード */
  readonly code: number;
  /** 次局面の番号 (-1 = 次局面なし) */
  readonly next: number;
  /** 重み。0 は無効 (やねうら王出力・ShogiGUI の選択から外れる) */
  readonly weight: number;
  /** 指し手の評価記号 (MoveMark) */
  readonly mark: number;
  /** .sbk の未解釈フィールド */
  readonly unknown?: Uint8Array[];
}

export interface LoadIssue {
  state: number;
  moveIndex: number;
  message: string;
}

export const DEFAULT_WEIGHT = 1;

/** 手を消す前に調べた結果 (Book.unreachableIfRemoved)。続けてその手を消すときに使い回す */
interface RemovalProbe {
  state: number;
  index: number;
  next: number;
  /** 調べたときの Book の structure (手を消したあとは、消した直後の値) */
  structure: number;
  /** その手を使わずにルートから辿れる局面 (全体を辿ったとき) */
  seen: Uint8Array | null;
  /** 辿れなくなる局面 (その先だけを調べて済ませたとき) */
  lost: number[] | null;
  /** その手を、ほかの書き換えを挟まずに消した */
  armed: boolean;
}

/** 手の先だけを調べるのは、この数の局面まで (超えたら全体を辿る。全体を辿るのは 100 万局面で 20〜50 ms) */
const LOCAL_REMOVAL_LIMIT = 20000;

class GrowTyped<T extends Int32Array | Uint32Array | Uint8Array> {
  constructor(
    public data: T,
    private readonly make: (n: number) => T,
  ) {}
  ensure(n: number): void {
    if (n <= this.data.length) return;
    // 小さいうちは倍、大きくなったら 1.25 倍 (100 万局面の配列を倍々で取ると、余りが大きい)
    let cap = Math.max(16, this.data.length);
    while (cap < n) cap = cap < 65536 ? cap * 2 : Math.ceil(cap * 1.25);
    const next = this.make(cap);
    next.set(this.data);
    this.data = next;
  }
}

export class Book {
  /** 読み込んだ .sbk (無ければ新規作成した定跡) */
  readonly base: SbkFile | null;
  readonly baseStateCount: number;
  stateCount: number;

  private readonly keyLo: GrowTyped<Uint32Array>;
  private readonly keyHi: GrowTyped<Uint32Array>;
  /** 照合用の 2 本目のハッシュ */
  private readonly checkLo: GrowTyped<Uint32Array>;
  private readonly checkHi: GrowTyped<Uint32Array>;
  private readonly known: GrowTyped<Uint8Array>;
  /** その局面に最初に到達したときの親と指し手 (局面の復元に使う。指し手を消しても事実として残る) */
  private readonly parentState: GrowTyped<Int32Array>;
  private readonly parentCode: GrowTyped<Int32Array>;
  private readonly index: PositionIndex;

  /** ルート局面 (Position フィールドを持つ state) と、その SFEN */
  readonly rootSfen = new Map<number, string>();
  /** 変更した局面の指し手一覧 */
  private readonly movesOverride = new Map<number, MoveRec[]>();
  private readonly commentOverride = new Map<number, string | null>();
  /** SBookEval (局面のエンジン解析結果) のペイロード */
  private readonly evalsOverride = new Map<number, Uint8Array[]>();
  /** 新しく作った局面の属性 (.sbk の Games など) */
  private readonly created = new Set<number>();
  /** 書き出し時に作り直す必要がある局面 */
  readonly dirty = new Set<number>();
  /** 読み込み時点でルートから辿れなかった局面 (中身を知らないので保存時もそのまま残す) */
  readonly originalUnreachable: Uint8Array;
  readonly loadIssues: LoadIssue[] = [];
  /** 同じ局面に複数の state があった場合 (後から見つかった方 → 先の方) */
  readonly duplicateStates = new Map<number, number>();
  /** 64bit ハッシュが別の局面と衝突した局面 (SFEN → state)。普通は空 */
  private readonly collisions = new Map<string, number>();
  /**
   * 手を消して、どこからも辿れなくなった局面 (消した続き)。同じ局面を探しても見つからない
   * (指し直しても、別の手順で着いても、新しい空の局面になる。開き直したときと同じ)。消す手の Undo で戻る。
   */
  private readonly deleted = new Set<number>();
  /** 消した局面のあとで、同じ局面として新しく作った局面 (消した方 → 新しい方) */
  private readonly successor = new Map<number, number>();
  private originalUnreachableList: number[] | null = null;
  /**
   * 辿れる局面を変えうる書き換え (手・ルート・局面の追加と削除) のたびに増える。
   * 下の「変更」の節に書き換えを足すときは、touchStructure を呼ぶこと。
   */
  private structure = 0;
  /**
   * unreachableIfRemoved で調べた結果 (その手を使わずにルートから辿れる局面)。
   * 続けてその手を消すとき、orphansFrom がもう一度全体を辿らずに済ませるのに使う (100 万局面で 1 回 50 ms ほど)。
   * 調べたあとに別の書き換えがあれば捨てる。
   */
  private removalProbe: RemovalProbe | null = null;
  /**
   * 局面に入ってくる手の数 (どの局面からの手も数える)。手を消すときに、その先だけを調べて済ませるのに使う。
   * 初めて使うときに全体を数え、手の追加・削除のたびに直す。stamp が structure と違えば (直していない書き換えがあった) 数え直す。
   */
  private inDegree: { stamp: number; data: Int32Array } | null = null;
  /** 手を消す前の調べを、その先だけで済ませた回数と、全体を辿った回数 (テストと計測用) */
  readonly removalStats = { local: 0, full: 0 };
  author?: string;
  description?: string;
  headerChanged = false;
  /** 本体の方針。ファイルに書かれていなければ shortest */
  rule: BodyRule = "shortest";
  readonly loadedRule: BodyRule = "shortest";
  /** 読み込んだファイルに書かれていた本体の親 (局面 → 親局面)。保存時に書き直すか判断する */
  readonly loadedBody = new Map<number, number>();
  private readonly body: GrowTyped<Int32Array>;

  private constructor(base: SbkFile | null, capacity: number) {
    this.base = base;
    this.baseStateCount = base ? base.stateCount : 0;
    this.stateCount = this.baseStateCount;
    const cap = Math.max(16, capacity);
    this.keyLo = new GrowTyped(new Uint32Array(cap), (n) => new Uint32Array(n));
    this.keyHi = new GrowTyped(new Uint32Array(cap), (n) => new Uint32Array(n));
    this.checkLo = new GrowTyped(new Uint32Array(cap), (n) => new Uint32Array(n));
    this.checkHi = new GrowTyped(new Uint32Array(cap), (n) => new Uint32Array(n));
    this.known = new GrowTyped(new Uint8Array(cap), (n) => new Uint8Array(n));
    this.parentState = new GrowTyped(new Int32Array(cap).fill(-1), (n) => new Int32Array(n).fill(-1));
    this.parentCode = new GrowTyped(new Int32Array(cap), (n) => new Int32Array(n));
    this.body = new GrowTyped(new Int32Array(cap).fill(-1), (n) => new Int32Array(n).fill(-1));
    this.index = new PositionIndex(capacity, this.keyLo, this.keyHi);
    this.originalUnreachable = new Uint8Array(this.baseStateCount);
    this.author = base?.author;
    this.description = base?.description;
  }

  /** 空の定跡 (ルート 1 つ) を作る。 */
  static create(rootSfen = `${HIRATE_SFEN} 1`): Book {
    const book = new Book(null, 1024);
    book.addRootState(rootSfen);
    return book;
  }

  static fromSbkBytes(bytes: Uint8Array): Book {
    return Book.fromSbk(decodeSbk(bytes));
  }

  static fromSbk(file: SbkFile): Book {
    const book = new Book(file, file.stateCount + 1024);
    for (const [state, sfen] of file.positions) book.rootSfen.set(state, sfen);
    book.indexBase();
    for (let s = 0; s < file.stateCount; s++) {
      if (!book.known.data[s]) book.originalUnreachable[s] = 1;
    }
    // 本体: 既定 (最も短い出現) に、ファイルに書かれた指定を重ねる
    for (const [s, list] of file.stateUnknown) {
      for (const raw of list) {
        const v = readVarintField(raw, EXT_BODY_PARENT);
        if (v !== null && v >= 0 && v < file.stateCount) book.loadedBody.set(s, v);
      }
    }
    for (const raw of [...file.topBefore, ...file.topAfter]) {
      const v = readVarintField(raw, EXT_RULE);
      if (v === 1) (book as { loadedRule: BodyRule }).loadedRule = "longest";
    }
    book.rule = book.loadedRule;
    const canonical = computeBodies(book, book.roots, "shortest");
    book.body.data.set(canonical.subarray(0, Math.min(canonical.length, book.body.data.length)));
    for (const [s, p] of book.loadedBody) book.body.data[s] = p;
    return book;
  }

  /** ルートから深さ優先で全局面を再生し、局面ハッシュの索引を作る。 */
  private indexBase(): void {
    const file = this.base!;
    const known = this.known.data;
    const stackState: number[] = [];
    const stackMove: number[] = [];
    const stackApplied: Array<ReturnType<typeof applySbkMove> | null> = [];
    for (const [root, sfen] of this.rootSfen) {
      if (known[root]) continue;
      let board: Board;
      try {
        board = Board.fromSfen(sfen);
      } catch (e) {
        this.loadIssues.push({ state: root, moveIndex: -1, message: (e as Error).message });
        continue;
      }
      this.register(root, board, -1, 0);
      stackState.push(root);
      stackMove.push(file.movesStart[root]);
      stackApplied.push(null);
      while (stackState.length) {
        const top = stackState.length - 1;
        const s = stackState[top];
        const k = stackMove[top];
        if (k < file.movesStart[s + 1]) {
          stackMove[top] = k + 1;
          const t = file.moveNext[k];
          if (t < 0 || known[t]) continue;
          let applied;
          try {
            applied = applySbkMove(board, file.moveCode[k]);
          } catch (e) {
            this.loadIssues.push({ state: s, moveIndex: k - file.movesStart[s], message: (e as Error).message });
            continue;
          }
          this.register(t, board, s, file.moveCode[k]);
          stackState.push(t);
          stackMove.push(file.movesStart[t]);
          stackApplied.push(applied);
        } else {
          stackState.pop();
          stackMove.pop();
          const applied = stackApplied.pop();
          if (applied) board.undo(applied);
        }
      }
    }
  }

  private register(state: number, board: Board, parent: number, code: number): void {
    this.ensureCapacity(state + 1);
    this.keyLo.data[state] = board.hashLo;
    this.keyHi.data[state] = board.hashHi;
    this.checkLo.data[state] = board.checkLo;
    this.checkHi.data[state] = board.checkHi;
    this.known.data[state] = 1;
    this.parentState.data[state] = parent;
    this.parentCode.data[state] = code;
    const existing = this.index.setIfAbsent(board.hashLo, board.hashHi, state);
    if (existing === state) return;
    const sfen = board.sfen();
    if (this.checkMatches(existing, board)) {
      // 消した局面の代わりに作った局面なら、消した方から辿れるようにする (同じ局面の重複ではない)
      if (this.live(existing) < 0) this.successor.set(this.tail(existing), state);
      else this.duplicateStates.set(state, existing);
    } else if (!this.collisions.has(sfen)) {
      this.collisions.set(sfen, state);
    } else {
      const c = this.collisions.get(sfen)!;
      if (this.live(c) < 0) this.successor.set(this.tail(c), state);
      else this.duplicateStates.set(state, c);
    }
  }

  /** 消した局面なら、そのあとに作った同じ局面 (無ければ -1) */
  private live(state: number): number {
    let s = state;
    while (s >= 0 && this.deleted.has(s)) s = this.successor.get(s) ?? -1;
    return s;
  }

  /** 消した局面の並び (消した方 → 新しい方) の最後 */
  private tail(state: number): number {
    let s = state;
    while (this.successor.has(s)) s = this.successor.get(s)!;
    return s;
  }

  /** 消した続きか (ツリー・保存には出ない。同じ局面を探しても見つからない) */
  isDeleted(state: number): boolean {
    return this.deleted.has(state);
  }

  /**
   * @internal 手を消したあと: start から辿れる局面のうち、保存で残る局面 (ルートと、読み込み時に辿れなかった局面から辿れるもの)
   * でなくなったもの。別の手順から辿れる局面は入らない。
   */
  orphansFrom(start: number): number[] {
    if (start < 0 || start >= this.stateCount || this.rootSfen.has(start)) return [];
    if (!this.originalUnreachableList) {
      this.originalUnreachableList = [];
      for (let s = 0; s < this.baseStateCount; s++) if (this.originalUnreachable[s]) this.originalUnreachableList.push(s);
    }
    const probe = this.removalProbe;
    this.removalProbe = null;
    const usable = probe !== null && probe.armed && probe.structure === this.structure && probe.next === start;
    // その先だけを調べて、全部が辿れなくなると分かっている (読み込み時に辿れなかった局面からも入れない)
    if (usable && probe.lost) return probe.lost.filter((s) => !this.deleted.has(s));
    const kept = usable && probe.seen && probe.seen.length === this.stateCount ? this.extendReach(probe.seen, this.originalUnreachableList) : this.reachable(this.originalUnreachableList);
    const out: number[] = [];
    const stack = [start];
    while (stack.length) {
      const s = stack.pop()!;
      if (kept[s] || this.deleted.has(s)) continue;
      kept[s] = 2; // 見た
      out.push(s);
      for (let i = 0, n = this.moveCount(s); i < n; i++) {
        const t = this.nextOf(s, i);
        if (t >= 0 && !kept[t]) stack.push(t);
      }
    }
    return out;
  }

  /** seen (ルートから辿れる局面) に、extra から辿れる局面を足す。seen を書き換えて返す */
  private extendReach(seen: Uint8Array, extra: readonly number[]): Uint8Array {
    const stack: number[] = [];
    for (const r of extra) {
      if (r >= 0 && r < this.stateCount && !seen[r]) {
        seen[r] = 1;
        stack.push(r);
      }
    }
    this.spread(seen, stack, 1);
    return seen;
  }

  /** 局面に入ってくる手の数 (いまの定跡のもの) */
  private inDegrees(): Int32Array {
    const cur = this.inDegree;
    if (cur && cur.stamp === this.structure && cur.data.length >= this.stateCount) return cur.data;
    const data = new Int32Array(Math.ceil(this.stateCount * 1.25) + 1024);
    const base = this.base;
    if (base) {
      // 書き換えていない局面の手は、読み込んだ配列を直接読む
      const next = base.moveNext;
      if (this.movesOverride.size === 0) {
        for (let k = 0; k < next.length; k++) if (next[k] >= 0) data[next[k]]++;
      } else {
        for (let st = 0; st < this.baseStateCount; st++) {
          if (this.movesOverride.has(st)) continue;
          for (let k = base.movesStart[st]; k < base.movesStart[st + 1]; k++) if (next[k] >= 0) data[next[k]]++;
        }
      }
    }
    for (const list of this.movesOverride.values()) for (const m of list) if (m.next >= 0) data[m.next]++;
    this.inDegree = { stamp: this.structure, data };
    return data;
  }

  /**
   * state の i 番目の手 (行き先 t) を消すと辿れなくなる局面を、t の先だけを調べて求める。
   * t から辿れる局面のどれにも、その外から入る手が無ければ (入るのは消す手だけ)、その全部が辿れなくなる。
   * そう言い切れないとき (外から入る手がある・ルートや読み込み時に辿れなかった局面を含む・多すぎる) は null (全体を辿って調べる)。
   * 手の元 (state) がルートから辿れることは、呼ぶ側が請け合う。
   *
   * t の先に state があるとき (消す手を通って元に戻る循環) も null: state はルートから辿れるので全部は辿れなくならないし、
   * 消す手を「中から入る手」として二重に数えてしまう。state が無ければ、消す手は外から入る手で、数えるのは最初の 1 回だけ。
   */
  private lostLocally(state: number, t: number): number[] | null {
    const degree = this.inDegrees();
    /** t から辿れる局面 → その中から入る手の数 (t は消す手の分も数える) */
    const inside = new Map<number, number>([[t, 1]]);
    const found: number[] = [];
    const stack = [t];
    while (stack.length) {
      const s = stack.pop()!;
      if (s === state || found.length >= LOCAL_REMOVAL_LIMIT) return null;
      if (this.rootSfen.has(s) || this.deleted.has(s) || (s < this.baseStateCount && this.originalUnreachable[s])) return null;
      found.push(s);
      const n = this.moveCount(s);
      for (let k = 0; k < n; k++) {
        const u = this.nextOf(s, k);
        if (u < 0) continue;
        const c = inside.get(u);
        if (c === undefined) {
          inside.set(u, 1);
          stack.push(u);
        } else inside.set(u, c + 1);
      }
    }
    for (const [u, c] of inside) if (degree[u] !== c) return null;
    return found;
  }

  /** @internal 消した続きにする / 戻す (DeleteMove とその Undo) */
  markDeleted(states: readonly number[], on: boolean): void {
    this.touchStructure();
    for (const s of states) {
      if (on) this.deleted.add(s);
      else this.deleted.delete(s);
    }
  }

  private ensureCapacity(n: number): void {
    this.keyLo.ensure(n);
    this.keyHi.ensure(n);
    this.checkLo.ensure(n);
    this.checkHi.ensure(n);
    this.known.ensure(n);
    this.parentState.ensure(n);
    this.parentCode.ensure(n);
    this.body.ensure(n);
  }

  /**
   * 読むだけの口を作る (閲覧定跡用)。局面を引くのに要るものだけを渡すので、作ったあとこの Book を手放せば、
   * 編集・保存にしか使わないもの (元のバイト列など) は解放される。読み込んだままの定跡でだけ使える。
   */
  toLookup(): BookLookup {
    if (!this.base || this.stateCount !== this.baseStateCount || this.movesOverride.size || this.evalsOverride.size) {
      throw new Error("toLookup: 読み込んだままの .sbk でだけ使える");
    }
    return new BookLookup(this.base, this.index, this.checkLo.data, this.checkHi.data, this.collisions);
  }

  // ---- 参照 ------------------------------------------------------------

  get roots(): number[] {
    return [...this.rootSfen.keys()];
  }

  /**
   * 本体の指定: 局面 → 本体の親局面 (-1 = ルートか指定なし)。長さは stateCount 以上。
   * ツリーで使えない指定 (枝が無い・親が辿れない・自分自身) も、そのまま持つ (unfold が、そのツリーでの方針どおりの出現にする)。
   */
  get bodyParent(): Int32Array {
    return this.body.data;
  }

  /** parent から child へ入る指し手があるか。 */
  hasEdge(parent: number, child: number): boolean {
    const m = this.moveCount(parent);
    for (let i = 0; i < m; i++) if (this.nextOf(parent, i) === child) return true;
    return false;
  }

  isKnown(state: number): boolean {
    return state >= 0 && state < this.stateCount && this.known.data[state] === 1;
  }

  /** このアプリ内の局面ハッシュ (64bit を [lo, hi] で)。 */
  positionKey(state: number): [number, number] {
    return [this.keyLo.data[state], this.keyHi.data[state]];
  }

  /** 2 本のハッシュの組 (ほかの定跡で同じ局面を探す: findByHashes)。 */
  hashesOf(state: number): [number, number, number, number] {
    return [this.keyLo.data[state], this.keyHi.data[state], this.checkLo.data[state], this.checkHi.data[state]];
  }

  /** hashesOf と同じ局面の state (無ければ -1)。盤を作らないので、見えているノードごとに引ける。 */
  findByHashes(lo: number, hi: number, checkLo: number, checkHi: number): number {
    const s = this.index.get(lo, hi);
    return s >= 0 && this.checkLo.data[s] === checkLo && this.checkHi.data[s] === checkHi ? this.live(s) : -1;
  }

  moveCount(state: number): number {
    if (state < 0 || state >= this.stateCount) return 0;
    const o = this.movesOverride.get(state);
    if (o) return o.length;
    if (state < this.baseStateCount) return this.base!.movesStart[state + 1] - this.base!.movesStart[state];
    return 0;
  }

  move(state: number, i: number): MoveRec {
    const o = this.movesOverride.get(state);
    if (o) return o[i];
    const f = this.base!;
    const k = f.movesStart[state] + i;
    return {
      code: f.moveCode[k],
      next: f.moveNext[k],
      weight: f.moveWeight[k],
      mark: f.moveMark[k],
      unknown: f.moveUnknown.get(k),
    };
  }

  /** 割り当てなしで次局面だけ読む (全体を走査する処理用)。 */
  nextOf(state: number, i: number): number {
    const o = this.movesOverride.get(state);
    if (o) return o[i].next;
    return this.base!.moveNext[this.base!.movesStart[state] + i];
  }

  weightOf(state: number, i: number): number {
    const o = this.movesOverride.get(state);
    if (o) return o[i].weight;
    return this.base!.moveWeight[this.base!.movesStart[state] + i];
  }

  codeOf(state: number, i: number): number {
    const o = this.movesOverride.get(state);
    if (o) return o[i].code;
    return this.base!.moveCode[this.base!.movesStart[state] + i];
  }

  moves(state: number): MoveRec[] {
    const n = this.moveCount(state);
    const out: MoveRec[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this.move(state, i);
    return out;
  }

  usiOf(state: number, i: number): string {
    return sbkMoveToUsi(this.codeOf(state, i));
  }

  findMove(state: number, usi: string): number {
    const n = this.moveCount(state);
    for (let i = 0; i < n; i++) if (sbkMoveToUsi(this.codeOf(state, i)) === usi) return i;
    return -1;
  }

  /** コメントのある局面とコメント (順不同)。 */
  *comments(): Generator<[number, string]> {
    if (this.base) for (const [s, c] of this.base.comments) if (!this.commentOverride.has(s)) yield [s, c];
    for (const [s, c] of this.commentOverride) if (c) yield [s, c];
  }

  comment(state: number): string | undefined {
    if (this.commentOverride.has(state)) return this.commentOverride.get(state) ?? undefined;
    if (state < this.baseStateCount) return this.base!.comments.get(state);
    return undefined;
  }

  /** 局面のエンジン解析結果 (SBookEval のペイロード、未加工)。 */
  evalsRaw(state: number): Uint8Array[] {
    const o = this.evalsOverride.get(state);
    if (o) return o;
    if (state < this.baseStateCount) return this.base!.evals.get(state) ?? [];
    return [];
  }

  /** 解析結果のある局面 (順不同)。 */
  *statesWithEvals(): Generator<number> {
    if (this.base) for (const s of this.base.evals.keys()) if (!this.evalsOverride.has(s)) yield s;
    for (const [s, e] of this.evalsOverride) if (e.length) yield s;
  }

  isCreated(state: number): boolean {
    return this.created.has(state);
  }

  /** 局面を盤として復元する (最初に到達した手順を辿って再生する)。 */
  boardOf(state: number): Board {
    if (!this.isKnown(state)) throw new MoveError(`unknown state ${state}`);
    const codes: number[] = [];
    let cur = state;
    while (this.parentState.data[cur] >= 0) {
      codes.push(this.parentCode.data[cur]);
      cur = this.parentState.data[cur];
    }
    const sfen = this.rootSfen.get(cur);
    if (sfen === undefined) throw new MoveError(`state ${state} is not connected to a root`);
    const board = Board.fromSfen(sfen);
    for (let i = codes.length - 1; i >= 0; i--) applySbkMove(board, codes[i]);
    return board;
  }

  /** 手数を除いた SFEN。 */
  sfenOf(state: number): string {
    return this.boardOf(state).sfen();
  }

  /** 盤と同じ局面の state (無ければ -1)。 */
  private checkMatches(state: number, board: Board): boolean {
    return this.checkLo.data[state] === board.checkLo && this.checkHi.data[state] === board.checkHi;
  }

  findState(board: Board): number {
    const s = this.index.get(board.hashLo, board.hashHi);
    if (s < 0) return -1;
    // 64bit ハッシュの衝突に備えて、別の乱数表の 2 本目のハッシュでも照合する。消した続きは見つからない
    if (this.checkMatches(s, board)) return this.live(s);
    return this.collisions.size ? this.live(this.collisions.get(board.sfen()) ?? -1) : -1;
  }

  findStateBySfen(sfen: string): number {
    return this.findState(Board.fromSfen(sfen));
  }

  /**
   * ルートから辿れる全局面を深さ優先で 1 回ずつ訪ねる。board は使い回すので、
   * コールバックの外へ持ち出すときは clone() すること。
   */
  forEachPosition(visit: (state: number, board: Board) => void): void {
    const seen = new Uint8Array(this.stateCount);
    for (const root of this.rootSfen.keys()) {
      if (seen[root]) continue;
      seen[root] = 1;
      const board = this.boardOf(root);
      visit(root, board);
      const stackState = [root];
      const stackIter = [0];
      const stackApplied: Array<ReturnType<typeof applySbkMove> | null> = [null];
      while (stackState.length) {
        const top = stackState.length - 1;
        const s = stackState[top];
        const i = stackIter[top];
        if (i < this.moveCount(s)) {
          stackIter[top] = i + 1;
          const t = this.nextOf(s, i);
          if (t < 0 || seen[t]) continue;
          seen[t] = 1;
          const applied = applySbkMove(board, this.codeOf(s, i));
          stackState.push(t);
          stackIter.push(0);
          stackApplied.push(applied);
          visit(t, board);
        } else {
          stackState.pop();
          stackIter.pop();
          const applied = stackApplied.pop();
          if (applied) board.undo(applied);
        }
      }
    }
  }

  /**
   * stack にある局面から、手を辿って着ける局面をすべて辿り、seen に mark を付ける (seen が 0 でない局面には入らない)。
   * stack の局面には、呼ぶ側が先に印を付けておく。skipState の skipIndex 番目の手は使わない。
   * visited を渡すと、辿った局面 (stack にあったものを含む) を足す。
   *
   * 全局面を辿る処理 (辿れる局面・消したら辿れなくなる局面・保存) がここを通る。moveCount / nextOf を 1 手ごとに呼ぶと、
   * そのたびに書き換えた局面の表を引くので、局面ごとに 1 回だけ引いて、読み込んだ配列を直接読む
   */
  private spread(seen: Uint8Array, stack: number[], mark: number, skipState = -1, skipIndex = -1, visited?: number[]): void {
    const base = this.base;
    const baseCount = this.baseStateCount;
    const movesStart = base ? base.movesStart : null;
    const moveNext = base ? base.moveNext : null;
    const override = this.movesOverride;
    const anyOverride = override.size > 0;
    const count = this.stateCount;
    while (stack.length) {
      const s = stack.pop()!;
      if (visited !== undefined) visited.push(s);
      if (s < 0 || s >= count) continue;
      const o = anyOverride ? override.get(s) : undefined;
      if (o !== undefined) {
        for (let i = 0; i < o.length; i++) {
          if (s === skipState && i === skipIndex) continue;
          const t = o[i].next;
          if (t >= 0 && !seen[t]) {
            seen[t] = mark;
            stack.push(t);
          }
        }
      } else if (s < baseCount) {
        const from = movesStart![s];
        const to = movesStart![s + 1];
        for (let k = from; k < to; k++) {
          if (s === skipState && k - from === skipIndex) continue;
          const t = moveNext![k];
          if (t >= 0 && !seen[t]) {
            seen[t] = mark;
            stack.push(t);
          }
        }
      }
    }
  }

  /** ルートから辿れる局面。 */
  reachable(extraRoots: Iterable<number> = []): Uint8Array {
    const seen = new Uint8Array(this.stateCount);
    const stack: number[] = [];
    for (const r of [...this.rootSfen.keys(), ...extraRoots]) {
      if (r >= 0 && r < this.stateCount && !seen[r]) {
        seen[r] = 1;
        stack.push(r);
      }
    }
    this.spread(seen, stack, 1);
    return seen;
  }

  /**
   * state の i 番目の指し手を消したら、ルートから辿れなくなる局面の数。
   * 0 なら行き先は別の手順から辿れる。削除の確認に使う。
   * state がルートから辿れると分かっているとき (ツリーに出ている局面) は sourceReachable を渡すと、
   * 手の先だけを調べて済むことが多い (全体を辿らない)。結果は同じ。
   */
  unreachableIfRemoved(state: number, i: number, opts: { sourceReachable?: boolean } = {}): number {
    // その手を使わずにルートから辿れる局面を求め、手の行き先から辿れてそこに無い局面を数える
    // (全体を辿るのは 1 回。手の元が辿れないなら、消しても何も変わらない)
    this.removalProbe = null;
    const t = state >= 0 && i >= 0 && i < this.moveCount(state) ? this.nextOf(state, i) : -1;
    if (t < 0) return 0;
    if (opts.sourceReachable) {
      // 手の元がルートから辿れると分かっているなら、まず手の先だけを調べる (葉や、合流の無い枝はこれで済む)
      const lost = this.lostLocally(state, t);
      if (lost) {
        this.removalStats.local++;
        this.removalProbe = { state, index: i, next: t, structure: this.structure, seen: null, lost, armed: false };
        return lost.length;
      }
    }
    this.removalStats.full++;
    const seen = new Uint8Array(this.stateCount);
    const stack: number[] = [];
    for (const r of this.rootSfen.keys()) {
      if (!seen[r]) {
        seen[r] = 1;
        stack.push(r);
      }
    }
    this.spread(seen, stack, 1, state, i);
    // ここまでの seen は、この手を消したあとの「ルートから辿れる局面」そのもの。続けて消すときのために残す
    this.removalProbe = { state, index: i, next: t, structure: this.structure, seen, lost: null, armed: false };
    if (!seen[state] || seen[t]) return 0;
    const lost: number[] = [];
    seen[t] = 2;
    stack.push(t);
    this.spread(seen, stack, 2, -1, -1, lost);
    // 数えるのに付けた印を消す (残す seen は「辿れる局面」だけにする)
    for (const s of lost) seen[s] = 0;
    return lost.length;
  }

  // ---- 変更 (commands.ts からだけ呼ぶ) ----------------------------------

  /**
   * 辿れる局面を変えうる書き換えの回数。同じ値なら、そのあいだ辿れる局面は変わっていない
   * (DeleteMove が、取り消した直後のやり直しで、前に求めた「消える局面」を使い回すのに見る)。
   */
  get structureStamp(): number {
    return this.structure;
  }

  /**
   * 辿れる局面を変えうる書き換えをした: 調べておいた結果 (removalProbe) はもう使えない。
   * 入ってくる手の数 (inDegree) は、この書き換えで増える行き先 (added)・減る行き先 (removed) を直して使い続ける
   * (新しい局面が配列に収まらなければ、次に使うときに数え直す)
   */
  private touchStructure(added = -1, removed = -1): void {
    const degree = this.inDegree;
    const valid = degree !== null && degree.stamp === this.structure;
    this.structure++;
    this.removalProbe = null;
    if (!valid) return;
    if (added >= degree.data.length || removed >= degree.data.length) return;
    if (added >= 0) degree.data[added]++;
    if (removed >= 0) degree.data[removed]--;
    degree.stamp = this.structure;
  }

  private ensureOverride(state: number): MoveRec[] {
    let o = this.movesOverride.get(state);
    if (!o) {
      o = this.moves(state);
      this.movesOverride.set(state, o);
    }
    return o;
  }

  /** @internal */
  insertMove(state: number, index: number, rec: MoveRec): void {
    this.touchStructure(rec.next);
    const o = this.ensureOverride(state);
    o.splice(index, 0, rec);
    this.dirty.add(state);
  }

  /** @internal */
  removeMove(state: number, index: number): MoveRec {
    const probe = this.removalProbe;
    const before = this.structure;
    const o = this.ensureOverride(state);
    const [rec] = o.splice(index, 1);
    this.touchStructure(-1, rec.next);
    this.dirty.add(state);
    // 直前に unreachableIfRemoved で調べた手を、ほかの書き換えを挟まずに消した: 調べた結果は、消したあとの辿れる局面になる
    if (probe && probe.structure === before && probe.state === state && probe.index === index && probe.next === rec.next) {
      this.removalProbe = { ...probe, structure: this.structure, armed: true };
    }
    return rec;
  }

  /** @internal */
  replaceMove(state: number, index: number, rec: MoveRec): MoveRec {
    const o = this.ensureOverride(state);
    const old = o[index];
    this.touchStructure(rec.next, old.next);
    o[index] = rec;
    this.dirty.add(state);
    return old;
  }

  /** @internal */
  setComment(state: number, text: string | null): void {
    this.commentOverride.set(state, text);
    this.dirty.add(state);
  }

  /** @internal 本体の親を変える (SetBody / SetBodies から)。 */
  setBodyParent(state: number, parent: number): void {
    this.ensureCapacity(state + 1);
    this.body.data[state] = parent;
  }

  /** @internal */
  setEvalsRaw(state: number, evals: Uint8Array[]): void {
    this.evalsOverride.set(state, evals);
    this.dirty.add(state);
  }

  /**
   * @internal
   * state から usi を指した先の局面を探し、無ければ作る。
   * 戻り値の code は .sbk の指し手コード。
   */
  resolveNext(state: number, usi: string): { code: number; next: number; created: boolean } {
    const board = this.boardOf(state);
    const mover = board.turn;
    const applied = board.applyUsi(usi);
    return this.resolveBoard(state, encodeSbkMove(applied, mover), board);
  }

  /**
   * @internal
   * state から code の手を指した後の盤 board の局面を探し、無ければ作る (盤を使い回す一括取り込み用)。
   */
  resolveBoard(state: number, code: number, board: Board): { code: number; next: number; created: boolean } {
    const found = this.findState(board);
    if (found >= 0) return { code, next: found, created: false };
    this.touchStructure();
    const id = this.stateCount++;
    this.ensureCapacity(this.stateCount);
    this.register(id, board, state, code);
    this.body.data[id] = state; // 新しい局面の本体は、作った手の出現
    this.created.add(id);
    this.movesOverride.set(id, []);
    this.dirty.add(id);
    return { code, next: id, created: true };
  }

  /** @internal ルート指定を外す (AddRoot の Undo 用)。局面は辿れなくなれば保存時に消える。 */
  removeRoot(state: number): void {
    this.touchStructure();
    this.rootSfen.delete(state);
    this.dirty.add(state);
  }

  /** @internal ルート局面を足す (既にあればその state を返す)。 */
  addRootState(sfen: string): number {
    this.touchStructure();
    const board = Board.fromSfen(sfen);
    const found = this.findState(board);
    if (found >= 0) {
      if (!this.rootSfen.has(found)) {
        this.rootSfen.set(found, sfen);
        this.dirty.add(found);
      }
      return found;
    }
    const id = this.stateCount++;
    this.ensureCapacity(this.stateCount);
    this.register(id, board, -1, 0);
    this.rootSfen.set(id, sfen);
    this.created.add(id);
    this.movesOverride.set(id, []);
    this.dirty.add(id);
    return id;
  }
}
