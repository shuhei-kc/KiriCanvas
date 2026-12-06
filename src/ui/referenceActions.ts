// 閲覧定跡から編集中の定跡へ持ち込む操作: 数字キーの一括展開と、評価値の「ツリーに反映」。
// どちらも押したときだけ動く。開いただけでは定跡もツリーの評価値も変えない。
// 開いている間に手を足したときは、その手の評価値だけ入れる。

import { ref, shallowRef } from "vue";
import { type Command, ReplaceAllEvals, type addedEdges, isLegalMove } from "../core/book/commands";
import { NODE_BODY } from "../core/book/unfold";
import { positionKey, type ReferenceBook, type RefMove, type ScoreView } from "../core/formats/referenceBook";
import { type SbkEval, decodeEval } from "../core/sbk/codec";
import { sfenMain } from "../platform/precedents";
import { ORDER_LABELS, topCandidates } from "./referenceRows";
import { displayScore, moverScore, referenceBook, shownCandidates } from "./references";
import { type Session, editHooks, notify } from "./session";

/** 閲覧定跡の手の値を、局面の解析結果として書く形にする (先手から見た値)。値が無ければ null。 */
function evalRecord(reference: ReferenceBook, key: string, m: RefMove): SbkEval | null {
  const value = displayScore(reference.scoreView, key, m.score);
  return value === null ? null : { value, depth: m.depth ?? 0, selDepth: 0, nodes: 0n, variation: "", engineName: reference.name };
}

/** その局面の本体へ入る手か (合流は本体へ入る手の値にする) */
function entersBody(s: Session, state: number, next: number): boolean {
  const body = s.view.bodyNode[next];
  return body !== undefined && body >= 0 && s.view.parent[body] >= 0 && s.view.state[s.view.parent[body]] === state;
}

/**
 * 閲覧定跡を開いている間に足した手に、その手の値を入れる。評価値のある局面は上書きしない。
 *
 * 引いたことのある局面 (候補手の表に出ている局面はそう) は、待たずにその場で入れる。
 * 待つと (ファイルが書き換えられていないかを見るだけでも 1 コマ遅れる)、足した手が評価値なしで 1 回描かれてから評価値が入り、
 * 定跡パネルの評価値の行が消えて戻る・ノードの評価値が遅れて出る、というちらつきになる。
 *
 * その場で入れた値は、引いたときのファイルの中身。そのあとファイルが書き換えられているかもしれないので
 * (同じ局面にとどまったままだと、だれも見に行っていない)、入れた後でファイルの印 (大きさ + 更新時刻) を見に行き、
 * 変わっていたときだけ引き直して、入れた値を置き換える。変わっていなければ何もしない (描き直しも起きない)。
 */
async function fillAddedEvals(s: Session, command: Command, edges: ReturnType<typeof addedEdges>): Promise<void> {
  const reference = referenceBook.value;
  if (!reference) return;
  const states = new Map<number, typeof edges>();
  for (const e of edges) states.set(e.state, [...(states.get(e.state) ?? []), e]);
  /** この回に入れた値 (局面 → 入れた記録)。あとで置き換えるのは、これがそのまま残っている局面だけ */
  const written = new Map<number, SbkEval>();
  const sameAsWritten = (next: number): boolean => {
    const mine = written.get(next);
    const raw = s.book.evalsRaw(next);
    if (!mine || raw.length !== 1) return false;
    const now = decodeEval(raw[0]);
    return now.value === mine.value && now.depth === mine.depth && now.engineName === mine.engineName;
  };
  const attach = (state: number, key: string, moves: readonly RefMove[]) => {
    for (const e of states.get(state)!) {
      const m = moves.find((x) => x.usi === e.usi);
      const record = m ? evalRecord(reference, key, m) : null;
      if (record && !s.book.evalsRaw(e.next).length && entersBody(s, state, e.next)) {
        s.attachEvals(command, e.next, [record]);
        written.set(e.next, record);
      }
    }
  };
  // 先に、引いてある局面をその場で (ここまでは待たないので、手を足したのと同じ描画に入る)
  const waiting: Array<[number, string]> = [];
  const instant: Array<[number, string]> = [];
  const generation = reference.generation;
  for (const state of states.keys()) {
    const key = positionKey(s.book.sfenOf(state));
    const known = reference.peek(key);
    if (known === undefined) waiting.push([state, key]);
    else {
      attach(state, key, known?.moves ?? []);
      instant.push([state, key]);
    }
  }
  if (instant.length) {
    // ファイルの印を見に行く (間隔の下限は無視する: 手を足すたびに 1 回)。読み直していたら、その場で入れた分を引き直す
    await reference.refresh(true).catch(() => false);
    if (referenceBook.value !== reference) return;
    if (reference.generation !== generation) {
      for (const [state, key] of instant) {
        let moves: readonly RefMove[];
        try {
          moves = (await reference.lookup(key))?.moves ?? [];
        } catch {
          return; // 読めないことは候補手の表に出ている
        }
        if (referenceBook.value !== reference) return;
        for (const e of states.get(state)!) {
          const m = moves.find((x) => x.usi === e.usi);
          const record = m ? evalRecord(reference, key, m) : null;
          const mine = written.get(e.next);
          const changed = record ? !mine || record.value !== mine.value || record.depth !== mine.depth : !!mine;
          if (!changed || !entersBody(s, state, e.next)) continue;
          // 入れた値がそのまま残っているか、まだ空のときだけ (その間に利用者が書いた値は変えない)
          if (mine ? !sameAsWritten(e.next) : s.book.evalsRaw(e.next).length > 0) continue;
          s.attachEvals(command, e.next, record ? [record] : []);
          if (record) written.set(e.next, record);
          else written.delete(e.next);
        }
      }
    }
  }
  for (const [state, key] of waiting) {
    let moves: readonly RefMove[];
    try {
      moves = (await reference.lookup(key))?.moves ?? [];
    } catch {
      return; // 読めないことは候補手の表に出ている
    }
    if (referenceBook.value !== reference) return;
    attach(state, key, moves);
  }
}

editHooks.added = (s, command, edges) => void fillAddedEvals(s, command, edges);

/** 許容する悪化 n × 100 まで: 評価値のある手を、指す側から見て良い順に返す。 */
export function pickExpansion(moves: readonly RefMove[], view: ScoreView, sfen: string, n: number): string[] {
  const scored = moves
    .map((m) => ({ usi: m.usi, value: moverScore(view, sfen, m.score) }))
    .filter((m): m is { usi: string; value: number } => m.value !== null)
    .sort((a, b) => b.value - a.value);
  if (!scored.length) return [];
  const cutoff = scored[0].value - n * 100;
  return scored.filter((m) => m.value >= cutoff).map((m) => m.usi);
}

/** Q (n = 0): 選んでいる局面に、閲覧定跡の最善の手を足す (1 層分)。n > 0 なら最善から n × 100 以内の手をまとめて (いまはキーに無い)。 */
export async function expandFromReference(s: Session, n: number): Promise<void> {
  const ref = referenceBook.value;
  if (!ref) return notify("閲覧定跡を開くと、Q で最善の手を足せます");
  const state = s.state;
  if (state < 0) return notify("定跡に無い局面は展開できません");
  const sfen = sfenMain(s.sfen());
  let moves: readonly RefMove[];
  try {
    moves = (await ref.lookup(sfen))?.moves ?? [];
  } catch (e) {
    return notify(`閲覧定跡を読めませんでした: ${(e as Error).message}`, "error");
  }
  if (sfenMain(s.sfen()) !== sfen || referenceBook.value !== ref) return;
  const picked = pickExpansion(moves, ref.scoreView, sfen, n);
  if (!picked.length) return notify("閲覧定跡にこの局面の評価値がありません");
  const usis = picked.filter((usi) => s.book.findMove(state, usi) < 0 && isLegalMove(s.book.sfenOf(state), usi));
  const range = n === 0 ? "最善だけ" : `最善から -${n * 100} まで`;
  if (!usis.length) return notify(`追加する手はありません (${range})`);
  s.addMoves(state, usis, `閲覧定跡から展開 (${usis.length} 手、${range})`);
}

/**
 * 数字キー n: 候補手の表の上から n 手 (並べ替えている値のある手。前例・評価値・エンジンは表の並べ方による) を
 * 選んでいる局面に足し、最善 (表で一番上) の手へ進む。定跡にある手は並びもそのまま、無い手を表の順で下に足す (Undo 1 回分)。
 */
export function addTopCandidates(s: Session, n: number): void {
  const table = shownCandidates.value;
  if (!table || table.sfen !== sfenMain(s.sfen())) return notify("候補手の表がまだこの局面になっていません");
  if (s.state < 0) return notify("定跡に無い局面には足せません");
  const order = ORDER_LABELS[table.order];
  const usis = topCandidates(table.rows, table.order, n);
  if (!usis.length) return notify(`候補手の表に${order}のある手がありません`);
  const added = s.addCandidatesAndGo(usis, `候補手から追加 (${order}の上から ${n} 手)`);
  if (added >= 0) notify(added ? `${order}の上から ${usis.length} 手のうち、${added} 手を足しました` : `${order}の上から ${usis.length} 手はすべて定跡にあります`);
}

/** 走らせている「ツリーに反映」。進み具合を表に出す */
export const evalImport = shallowRef<EvalImport | null>(null);

const SLICE_MS = 6;
const REST_MS = 6;
const PAINT_MS = 250;
const PARALLEL = 4;

/**
 * 閲覧定跡の評価値をツリーに反映する。まず全局面の解析結果を消し (Undo 1 回で戻せる)、それから
 * 子のある局面を順に引いて、子の局面へ「入る手の値」を書き足す。合流は本体へ入る手の値にする (表示と同じ)。
 *
 * 数百万局面でも画面を止めないよう、少し動いたら休む。編集・移動・保存はその間もできる。
 * 途中で足した局面はこの回の対象にならない。Undo・中止・閲覧定跡を閉じる・ファイルの書き換えで止まる
 * (中止までに書いた分は残る。Undo で全部戻る)。
 */
export class EvalImport {
  readonly progress = ref({ done: 0, total: 0 });
  readonly command = new ReplaceAllEvals();
  private stopped = false;

  constructor(
    readonly session: Session,
    private readonly reference: ReferenceBook,
  ) {}

  stop(): void {
    this.stopped = true;
  }

  private get alive(): boolean {
    return !this.stopped && this.command.active && referenceBook.value === this.reference;
  }

  private write(state: number, key: string, moves: readonly RefMove[]): void {
    const s = this.session;
    const { book } = s;
    for (const m of moves) {
      const i = book.findMove(state, m.usi);
      const next = i >= 0 ? book.nextOf(state, i) : -1;
      if (next < 0 || !entersBody(s, state, next)) continue;
      const record = evalRecord(this.reference, key, m);
      if (record) {
        this.command.write(book, next, [record]);
        // 保存のあとに書いた分も「未保存」に出す (Undo の段は増やさない)
        s.history.touch();
      }
    }
  }

  async run(): Promise<void> {
    const s = this.session;
    const generation = this.reference.generation;
    const order: number[] = [];
    for (let n = 0; n < s.view.size; n++) {
      const state = s.view.state[n];
      if (s.view.kind[n] === NODE_BODY && state >= 0 && s.book.moveCount(state) > 0) order.push(state);
    }
    s.run(this.command);
    this.progress.value = { done: 0, total: order.length };
    let next = 0;
    let done = 0;
    let failure: Error | null = null;
    let sliceStart = performance.now();
    let painted = sliceStart;
    const worker = async () => {
      while (next < order.length && this.alive && !failure) {
        const state = order[next++];
        try {
          const key = positionKey(s.book.sfenOf(state));
          const entry = await this.reference.lookup(key);
          if (!this.alive) return;
          if (this.reference.generation !== generation) throw new Error("閲覧定跡のファイルが書き換えられました");
          if (entry) this.write(state, key, entry.moves);
        } catch (e) {
          failure = e as Error;
          return;
        }
        done++;
        const now = performance.now();
        if (now - painted >= PAINT_MS) {
          painted = now;
          this.progress.value = { done, total: order.length };
          s.evalsChanged();
        }
        if (now - sliceStart >= SLICE_MS) {
          await new Promise((r) => setTimeout(r, REST_MS));
          sliceStart = performance.now();
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    this.command.active = false;
    if (evalImport.value === this) evalImport.value = null;
    if (!this.stopped && referenceBook.value !== this.reference) notify("閲覧定跡を閉じた (替えた) ので、ツリーへの反映を止めました");
    else if (failure) notify(`ツリーへの反映を止めました: ${(failure as Error).message}`, "error");
    else if (this.stopped) notify(`ツリーへの反映を中止しました (${this.command.count} 局面まで)`);
    else if (done === order.length) notify(`閲覧定跡の評価値をツリーに反映しました (${this.command.count} 局面)`);
    s.evalsChanged();
  }
}

/** 「ツリーに反映」を押した。全部消してから取り直す。 */
export function startEvalImport(s: Session): void {
  const ref = referenceBook.value;
  if (!ref || evalImport.value) return;
  const job = new EvalImport(s, ref);
  evalImport.value = job;
  void job.run();
}
