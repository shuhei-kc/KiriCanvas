// 定跡の編集はすべてこのコマンドで行い、History で Undo / Redo する。

import { Position } from "tsshogi";
import { type SbkEval, encodeEval } from "../sbk/codec";
import { type Book, DEFAULT_WEIGHT, type MoveRec } from "./book";
import { computeBodies } from "./unfold";

export interface Command {
  readonly label: string;
  apply(book: Book): void;
  revert(book: Book): void;
}

export class CommandError extends Error {}

/** tsshogi で合法手かどうかを確かめる (王手放置・打ち歩詰め・二歩なども見る)。 */
export function isLegalMove(sfen: string, usi: string): boolean {
  const position = Position.newBySFEN(sfen.split(" ").length === 3 ? `${sfen} 1` : sfen);
  if (!position) return false;
  const move = position.createMoveByUSI(usi);
  return !!move && position.isValidMove(move);
}

/** 指し手を足す。既にあれば何もしない。 */
export class AddMove implements Command {
  readonly label: string;
  /** 実際に足したか (既にあった手なら false) */
  added = false;
  private index = -1;
  /** apply 後に分かる次局面 */
  next = -1;

  constructor(
    readonly state: number,
    readonly usi: string,
    readonly opts: { index?: number; weight?: number; validate?: boolean } = {},
  ) {
    this.label = `指し手を追加 (${usi})`;
  }

  apply(book: Book): void {
    const existing = book.findMove(this.state, this.usi);
    if (existing >= 0) {
      this.added = false;
      this.next = book.nextOf(this.state, existing);
      return;
    }
    if (this.opts.validate !== false && !isLegalMove(book.sfenOf(this.state), this.usi)) {
      throw new CommandError(`合法手ではありません: ${this.usi}`);
    }
    const { code, next } = book.resolveNext(this.state, this.usi);
    const rec: MoveRec = { code, next, weight: this.opts.weight ?? DEFAULT_WEIGHT, mark: 0 };
    this.index = Math.min(this.opts.index ?? book.moveCount(this.state), book.moveCount(this.state));
    book.insertMove(this.state, this.index, rec);
    this.added = true;
    this.next = next;
  }

  revert(book: Book): void {
    // 作った局面は辿れなくなるだけで残る (保存時に取り除く)。同じ手を再び指せば同じ局面に戻る。
    if (this.added) book.removeMove(this.state, this.index);
  }
}

/**
 * 指し手を消す。その先で、どこからも辿れなくなった局面 (消した続き) は消したものとして扱う
 * (指し直しても別の手順で着いても戻らない。保存にも出ない)。別の手順から辿れる局面はそのまま。Undo で全部戻る。
 *
 * 消した手で本体の指定が使えなくなった、まだ辿れる局面 (指定の枝がこの手だった局面・指定の親が消した続きに入った局面) は、
 * 指定を方針どおりの出現 (computeBodies(book, book.roots, book.rule)。開始局面が複数なら、先の開始局面から見たもの) に書き換える。
 * 使えない指定を残すと、あとで手を足したときに本体が動いたり、消した手を足し直したときに本体が戻ったりするため。Undo で指定も戻る。
 */
export class DeleteMove implements Command {
  readonly label: string;
  private index = -1;
  private rec: MoveRec | null = null;
  private orphans: number[] = [];
  /** 書き換える本体の指定 [局面, 新しい親] と、書き換える前の指定 */
  private bodies: Array<[number, number]> = [];
  private oldBodies: Array<[number, number]> = [];
  /** 取り消した直後の Book.structureStamp (-1 = まだ取り消していない) */
  private revertedAt = -1;

  constructor(
    readonly state: number,
    readonly usi: string,
  ) {
    this.label = `指し手を削除 (${usi})`;
  }

  apply(book: Book): void {
    this.index = book.findMove(this.state, this.usi);
    if (this.index < 0) throw new CommandError(`指し手がありません: ${this.usi}`);
    // 取り消してから何も書き換えていなければ (取り消し → やり直し)、定跡は前に消す直前と同じ形なので、消える局面も同じ。
    // 求め直すと全局面を辿る (100 万局面で 50 ms ほど)
    const same = this.rec !== null && book.structureStamp === this.revertedAt;
    this.rec = book.removeMove(this.state, this.index);
    if (!same) this.orphans = book.orphansFrom(this.rec.next);
    book.markDeleted(this.orphans, true);
    if (!same) this.bodies = this.lostBodies(book, this.rec.next);
    this.oldBodies = this.bodies.map(([s]) => [s, book.bodyParent[s]]);
    for (const [s, p] of this.bodies) book.setBodyParent(s, p);
  }

  /** 手を消した後に呼ぶ: 本体の指定が使えなくなった、まだ辿れる局面と、方針どおりの親。無ければ方針の計算 (局面数に比例) はしない */
  private lostBodies(book: Book, next: number): Array<[number, number]> {
    const lost = new Set<number>();
    if (next >= 0 && !book.isDeleted(next) && book.bodyParent[next] === this.state) lost.add(next);
    for (const o of this.orphans) {
      for (let i = 0, m = book.moveCount(o); i < m; i++) {
        const c = book.nextOf(o, i);
        if (c >= 0 && !book.isDeleted(c) && book.bodyParent[c] === o) lost.add(c);
      }
    }
    if (!lost.size) return [];
    const want = computeBodies(book, book.roots, book.rule);
    const out: Array<[number, number]> = [];
    for (const s of lost) if (want[s] >= 0) out.push([s, want[s]]);
    return out;
  }

  revert(book: Book): void {
    for (const [s, p] of [...this.oldBodies].reverse()) book.setBodyParent(s, p);
    book.markDeleted(this.orphans, false);
    if (this.rec) book.insertMove(this.state, this.index, this.rec);
    this.revertedAt = book.structureStamp;
  }
}

/** 指し手の並び (候補順) を変える。 */
export class ReorderMove implements Command {
  readonly label: string;
  private from = -1;

  constructor(
    readonly state: number,
    readonly usi: string,
    readonly to: number,
  ) {
    this.label = `並べ替え (${usi})`;
  }

  apply(book: Book): void {
    this.from = book.findMove(this.state, this.usi);
    if (this.from < 0) throw new CommandError(`指し手がありません: ${this.usi}`);
    const rec = book.removeMove(this.state, this.from);
    book.insertMove(this.state, Math.min(this.to, book.moveCount(this.state)), rec);
  }

  revert(book: Book): void {
    const at = book.findMove(this.state, this.usi);
    const rec = book.removeMove(this.state, at);
    book.insertMove(this.state, this.from, rec);
  }
}

/** 指し手の重み・評価記号を変える。重み 0 は無効。 */
export class SetMoveProps implements Command {
  readonly label: string;
  private old: MoveRec | null = null;

  constructor(
    readonly state: number,
    readonly usi: string,
    readonly props: { weight?: number; mark?: number },
  ) {
    this.label = `指し手の設定 (${usi})`;
  }

  apply(book: Book): void {
    const i = book.findMove(this.state, this.usi);
    if (i < 0) throw new CommandError(`指し手がありません: ${this.usi}`);
    if (this.props.weight !== undefined && (!Number.isInteger(this.props.weight) || this.props.weight < 0)) {
      throw new CommandError("重みは 0 以上の整数です");
    }
    const cur = book.move(this.state, i);
    this.old = book.replaceMove(this.state, i, { ...cur, ...this.props });
  }

  revert(book: Book): void {
    if (!this.old) return;
    book.replaceMove(this.state, book.findMove(this.state, this.usi), this.old);
  }
}

/** 局面コメントを変える (null で削除)。 */
export class SetComment implements Command {
  readonly label = "コメントを編集";
  private old: string | null = null;

  constructor(
    readonly state: number,
    readonly text: string | null,
  ) {}

  apply(book: Book): void {
    this.old = book.comment(this.state) ?? null;
    book.setComment(this.state, this.text === "" ? null : this.text);
  }

  revert(book: Book): void {
    book.setComment(this.state, this.old);
  }
}

/** 局面のエンジン解析結果 (.sbk の SBookEval) を置き換える。 */
export class SetEvals implements Command {
  readonly label = "評価値を編集";
  private old: Uint8Array[] = [];

  constructor(
    readonly state: number,
    readonly evals: SbkEval[],
  ) {}

  apply(book: Book): void {
    this.old = book.evalsRaw(this.state);
    book.setEvalsRaw(this.state, this.evals.map(encodeEval));
  }

  revert(book: Book): void {
    book.setEvalsRaw(this.state, this.old);
  }
}

/**
 * いくつかの局面の解析結果 (評価値) をまとめて消す (ツリーの「このノード以下の評価値を消す」)。Undo 1 回で全部戻る。
 * root は右クリックしたノードの局面 (編集した所として視点を保つのに使う)。
 */
export class ClearEvals implements Command {
  readonly label = "評価値を消す";
  private old = new Map<number, Uint8Array[]>();

  constructor(
    readonly root: number,
    readonly states: readonly number[],
  ) {}

  apply(book: Book): void {
    this.old.clear();
    for (const s of this.states) {
      const raw = book.evalsRaw(s);
      if (!raw.length) continue;
      this.old.set(s, raw);
      book.setEvalsRaw(s, []);
    }
  }

  revert(book: Book): void {
    for (const [s, raw] of this.old) book.setEvalsRaw(s, raw);
  }
}

/**
 * 全局面の解析結果を消してから、少しずつ書き足す (閲覧定跡の評価値をツリーに反映する)。
 * 数百万局面でも Undo 1 回で戻せるように、書き足した分もこのコマンドが持つ。
 * Undo すると active が false になり、続きを書き足す側はそこで止まる。
 */
export class ReplaceAllEvals implements Command {
  readonly label = "評価値をツリーに反映";
  /** まだ書き足している途中か */
  active = true;
  private old = new Map<number, Uint8Array[]>();
  private written = new Map<number, Uint8Array[]>();
  private captured = false;

  apply(book: Book): void {
    if (!this.captured) {
      this.captured = true;
      for (const s of book.statesWithEvals()) this.old.set(s, book.evalsRaw(s));
    }
    for (const s of this.old.keys()) book.setEvalsRaw(s, []);
    for (const [s, raw] of this.written) book.setEvalsRaw(s, raw);
  }

  revert(book: Book): void {
    this.active = false;
    for (const s of this.written.keys()) book.setEvalsRaw(s, []);
    for (const [s, raw] of this.old) book.setEvalsRaw(s, raw);
  }

  /** 局面の解析結果を書き足す。 */
  write(book: Book, state: number, evals: SbkEval[]): void {
    const raw = evals.map(encodeEval);
    this.written.set(state, raw);
    book.setEvalsRaw(state, raw);
  }

  get count(): number {
    return this.written.size;
  }
}

/** 作者・説明 (.sbk のヘッダ) を変える。 */
export class SetHeader implements Command {
  readonly label = "作者・説明を編集";
  private old: { author?: string; description?: string; changed: boolean } = { changed: false };

  constructor(readonly header: { author?: string; description?: string }) {}

  apply(book: Book): void {
    this.old = { author: book.author, description: book.description, changed: book.headerChanged };
    book.author = this.header.author;
    book.description = this.header.description;
    book.headerChanged = true;
  }

  revert(book: Book): void {
    book.author = this.old.author;
    book.description = this.old.description;
    book.headerChanged = this.old.changed;
  }
}

/** 本体 (子を並べる出現) を変える。changes は [局面, 本体の親局面] の組。 */
export class SetBodies implements Command {
  private old: Array<[number, number]> = [];

  constructor(
    readonly changes: ReadonlyArray<readonly [number, number]>,
    readonly label = "本体を移す",
  ) {}

  apply(book: Book): void {
    this.old = this.changes.map(([s]) => [s, book.bodyParent[s] ?? -1]);
    for (const [s, p] of this.changes) book.setBodyParent(s, p);
  }

  revert(book: Book): void {
    for (const [s, p] of [...this.old].reverse()) book.setBodyParent(s, p);
  }
}

/** 本体の方針 (最も短い / 最も長い出現に合わせる) を変える。 */
export class SetRule implements Command {
  readonly label = "本体の方針を変える";
  private old: Book["rule"] = "shortest";

  constructor(readonly rule: Book["rule"]) {}

  apply(book: Book): void {
    this.old = book.rule;
    book.rule = this.rule;
  }

  revert(book: Book): void {
    book.rule = this.old;
  }
}

/** ルート局面を足す (棋譜の開始局面が定跡に無いとき)。 */
export class AddRoot implements Command {
  readonly label = "開始局面を追加";
  state = -1;
  private added = false;

  constructor(readonly sfen: string) {}

  apply(book: Book): void {
    const before = book.rootSfen.size;
    this.state = book.addRootState(this.sfen);
    this.added = book.rootSfen.size > before;
  }

  revert(book: Book): void {
    if (this.added) book.removeRoot(this.state);
  }
}

/** 複数のコマンドを 1 回の Undo 単位にまとめる。途中で失敗したら全部戻す。 */
export class Batch implements Command {
  private done: Command[] = [];

  constructor(
    readonly label: string,
    readonly commands: Command[],
  ) {}

  apply(book: Book): void {
    this.done = [];
    try {
      for (const c of this.commands) {
        c.apply(book);
        this.done.push(c);
      }
    } catch (e) {
      for (const c of this.done.reverse()) c.revert(book);
      this.done = [];
      throw e;
    }
  }

  revert(book: Book): void {
    for (const c of [...this.done].reverse()) c.revert(book);
  }
}

/** 棋譜を定跡に反映する。Undo しても棋譜はそのまま残す (定跡から消えるだけ)。 */
export class ReflectRecord extends Batch {}

/**
 * 手順を定跡に足す (棋譜の取り込み)。各手の次局面は前の手を足した結果に依存するので、
 * Batch ではなく順に解決しながら AddMove を積む。
 */
export class AddLine implements Command {
  readonly label: string;
  done: AddMove[] = [];
  /** 足した後の各局面 (先頭は開始局面) */
  states: number[] = [];

  constructor(
    readonly start: number,
    readonly usis: readonly string[],
    readonly opts: { validate?: boolean } = {},
  ) {
    this.label = `手順を追加 (${usis.length} 手)`;
  }

  apply(book: Book): void {
    this.done = [];
    this.states = [this.start];
    let cur = this.start;
    try {
      for (const usi of this.usis) {
        const c = new AddMove(cur, usi, { validate: this.opts.validate });
        c.apply(book);
        this.done.push(c);
        cur = c.next;
        this.states.push(cur);
      }
    } catch (e) {
      for (const c of this.done.reverse()) c.revert(book);
      this.done = [];
      throw e;
    }
  }

  revert(book: Book): void {
    for (const c of [...this.done].reverse()) c.revert(book);
  }
}

/** コマンドで新しく足した枝 (親の局面・手・次局面)。 */
export function addedEdges(c: Command): Array<{ state: number; usi: string; next: number }> {
  if (c instanceof AddMove) return c.added ? [{ state: c.state, usi: c.usi, next: c.next }] : [];
  if (c instanceof AddLine) return c.done.flatMap(addedEdges);
  if (c instanceof Batch) return c.commands.flatMap(addedEdges);
  return [];
}

/**
 * 保存した中身がどの状態か (History.saveMark)。保存は「中身を作る → ファイルに書く (待つ)」なので、
 * 書き終わるまでの間に編集されても、保存済みにするのは中身を作った時点の状態だけにする。
 */
export interface SaveMark {
  /** undoStack の長さ */
  readonly depth: number;
  /** いちばん上のコマンド (同じ長さでも、取り消して別の編集をしたら違う) */
  readonly top: Command | undefined;
  /** Undo の段を増やさずに Book を書いた回数 (attach・評価値の反映の途中書き込み) */
  readonly touches: number;
}

export class History {
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];
  /** 実行済みのコマンドに後から付け足した編集 (元のコマンドと一緒に Undo / Redo する) */
  private attached = new Map<Command, Command[]>();
  /** 保存した状態 (未保存の変更があるかの判定用) */
  private saved: SaveMark = { depth: 0, top: undefined, touches: 0 };
  /** Undo の段を増やさずに Book を書いた回数 */
  private touches = 0;

  constructor(readonly book: Book) {}

  run<T extends Command>(command: T): T {
    command.apply(this.book);
    this.undoStack.push(command);
    this.redoStack = [];
    return command;
  }

  /**
   * 実行済みのコマンドに編集を付け足す。Undo の段を増やさない (手を足したあとに届く評価値など)。
   * そのコマンドが取り消されていたら何もしないで false。
   */
  attach(target: Command, command: Command): boolean {
    if (!this.undoStack.includes(target)) return false;
    command.apply(this.book);
    this.touches++;
    const list = this.attached.get(target);
    if (list) list.push(command);
    else this.attached.set(target, [command]);
    return true;
  }

  /** Undo できる操作の数 */
  get depth(): number {
    return this.undoStack.length;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Undo できるコマンド (次に Undo するものから順に) */
  undoList(): Command[] {
    return [...this.undoStack].reverse();
  }

  /** Redo できるコマンド (次に Redo するものから順に) */
  redoList(): Command[] {
    return [...this.redoStack].reverse();
  }

  /** 次に Undo するコマンド (実行はしない) */
  peekUndo(): Command | undefined {
    return this.undoStack[this.undoStack.length - 1];
  }

  /** 次に Redo するコマンド (実行はしない) */
  peekRedo(): Command | undefined {
    return this.redoStack[this.redoStack.length - 1];
  }

  undo(): Command | undefined {
    const c = this.undoStack.pop();
    if (!c) return undefined;
    for (const a of [...(this.attached.get(c) ?? [])].reverse()) a.revert(this.book);
    c.revert(this.book);
    this.redoStack.push(c);
    return c;
  }

  redo(): Command | undefined {
    const c = this.redoStack.pop();
    if (!c) return undefined;
    c.apply(this.book);
    for (const a of this.attached.get(c) ?? []) a.apply(this.book);
    this.undoStack.push(c);
    return c;
  }

  /** Undo の段を増やさずに Book を書いたことを知らせる (保存後なら「未保存」に戻す) */
  touch(): void {
    this.touches++;
  }

  /** いまの状態の印。保存する中身を作るときに取り、書き終わったら markSaved に渡す */
  saveMark(): SaveMark {
    return { depth: this.undoStack.length, top: this.peekUndo(), touches: this.touches };
  }

  /** mark の状態を保存済みにする (省略したら、いまの状態)。mark のあとの編集は未保存のまま */
  markSaved(mark: SaveMark = this.saveMark()): void {
    this.saved = mark;
  }

  get modified(): boolean {
    const s = this.saved;
    return s.depth !== this.undoStack.length || s.top !== this.peekUndo() || s.touches !== this.touches;
  }
}
