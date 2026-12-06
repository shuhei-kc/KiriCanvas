// 開いている定跡 1 つ分の状態と操作。UI はこれを通してだけ定跡を変える。
// Book などの大きなデータは Vue のリアクティブにしない (ui.revision を増やして再描画を知らせる)。
//
// 棋譜 (record) はツリーの選択とは独立した履歴。ツリーの選択は「履歴のいまの位置」を映す。
// 編集のあとは、全部作り直す代わりに変わったところだけ直す (手の追加・並べ替え・重みなど)。
// 増分で直せないとき (本体の指定が使えない局面があるなど) は全部作り直す。どちらでも表示は同じになる。

import { reactive, shallowRef } from "vue";
import { type Move, Position, Record, RecordFormatType, detectRecordFormat, importCSA, importJKFString, importKI2, importKIF } from "tsshogi";
import { type GameEnd, collectEnds } from "../core/formats/gameEnd";
import { Book } from "../core/book/book";
import {
  AddLine,
  AddMove,
  AddRoot,
  Batch,
  type Command,
  DeleteMove,
  History,
  ReflectRecord,
  ReorderMove,
  ReplaceAllEvals,
  ClearEvals,
  SetBodies,
  SetComment,
  SetEvals,
  SetHeader,
  SetMoveProps,
  type SaveMark,
  SetRule,
  addedEdges,
} from "../core/book/commands";
import { TreeCursor, type TreeLinks, appendLink, attachBetween, detachChild, relinkChildren, removeLastLink, treeLinks } from "../core/book/cursor";
import { type BookPath, pathToCSA, pathToJapaneseMoves, pathToKI2, pathToKIF, pathToSfen, pathToUsi } from "../core/book/path";
import { MoveRecord } from "../core/book/record";
import { bookToSbk } from "../core/book/toSbk";
import {
  type BodyRule,
  type BodyWarning,
  NODE_BODY,
  NODE_GONE,
  NODE_LOOP,
  NODE_MERGE,
  type TreeView,
  appendNode,
  bodyWarnings,
  computeBodies,
  ensureStates,
  nextCapacity,
  nodeMoves,
  parentStateOfNode,
  popNode,
  unfold,
  viewBodies,
} from "../core/book/unfold";
import { buildFromGames } from "../core/formats/gameSet";
import { bareSfen } from "../core/formats/sfenText";
import { type EdgePawnConflict, findEdgePawnConflicts } from "../core/inspect/edgePawn";
import { type LayoutChange, type TreeLayout, extendLeaf, inlineComment, layoutTree, resumeLayout, textUnits } from "../core/layout/treeLayout";
import { type SbkEval, decodeSbk, encodeSbk } from "../core/sbk/codec";
import { Board, flipSfen } from "../core/shogi/board";
import { japaneseMove } from "../core/shogi/notation";
import { rootName } from "../core/shogi/rootName";
import type { FileRef } from "../platform/files";
import { groupColor } from "./colors";

export const COL_W = 90;
export const COMMENT_UNIT_PX = 6;
/** positionOfState が覚えておく局面の数の上限 (1 つ約 3 KB = タブ 1 つあたり最大 12 MB ほど) */
export const POSITION_CACHE = 4096;
/** label が覚えておく指し手の表記の数の上限 */
const LABEL_CACHE = 50000;

/** 駒台の置き方。topBottom = 盤の上下 (既定。盤を大きく取れる)、sides = 盤の左右 (旧版と同じ) */
export type HandPlacement = "topBottom" | "sides";

const HAND_PLACEMENT_KEY = "kiricanvas.handPlacement";

function loadHandPlacement(): HandPlacement {
  try {
    return globalThis.localStorage?.getItem(HAND_PLACEMENT_KEY) === "sides" ? "sides" : "topBottom";
  } catch {
    return "topBottom";
  }
}

/** 見た目の好み (この端末だけに覚える。定跡のデータではない) */
export function saveHandPlacement(v: HandPlacement): void {
  try {
    globalThis.localStorage?.setItem(HAND_PLACEMENT_KEY, v);
  } catch {
    // 保存できなくても、開いている間は切り替わる
  }
}

const TREE_MAP_KEY = "kiricanvas.treeMap";

/** ツリーの全体図を出すか (既定は出さない。この端末に覚える) */
function loadTreeMap(): boolean {
  try {
    return globalThis.localStorage?.getItem(TREE_MAP_KEY) === "on";
  } catch {
    return false;
  }
}

export function saveTreeMap(on: boolean): void {
  try {
    globalThis.localStorage?.setItem(TREE_MAP_KEY, on ? "on" : "off");
  } catch {
    // 保存できなくても、開いている間は切り替わる
  }
}

export type CopyKind = "usi" | "kif" | "ki2" | "csa" | "sfen" | "ja";

export const COPY_LABELS: { [K in CopyKind]: string } = { usi: "USI", csa: "CSA", kif: "KIF", ki2: "KI2", ja: "指し手", sfen: "SFEN" };

const COPY_KIND_KEY = "kiricanvas.copyKind";

function loadCopyKind(): CopyKind {
  try {
    const v = globalThis.localStorage?.getItem(COPY_KIND_KEY);
    return v && v in COPY_LABELS ? (v as CopyKind) : "usi";
  } catch {
    return "usi";
  }
}

/** Ctrl/⌘+C で棋譜をコピーする形式 (棋譜欄のボタンで最後にコピーした形式。この端末に覚える) */
export function setCopyKind(kind: CopyKind): void {
  ui.copyKind = kind;
  try {
    globalThis.localStorage?.setItem(COPY_KIND_KEY, kind);
  } catch {
    // 保存できなくても、開いている間は変わる
  }
}

export const ui = reactive({
  revision: 0,
  message: "",
  /** 知らせの種類。error は少しのあいだ、ふつうの知らせ (操作の名前など) に上書きされない */
  messageKind: "info" as "info" | "error",
  /** 知らせに添えるボタン (無ければ null)。次の知らせで消える */
  messageAction: null as { label: string; run: () => void } | null,
  /** 盤で指した手をツリーに追加する */
  addToTree: true,
  flipped: false,
  handPlacement: loadHandPlacement(),
  /** ツリーの全体図を出す (ツールバーの「表示」) */
  treeMap: loadTreeMap(),
  /** Ctrl/⌘+C で棋譜をコピーする形式 (既定 USI) */
  copyKind: loadCopyKind(),
  /** 読み込み中などの表示 (空なら出さない) */
  busy: "",
});

/** エラーの知らせを、ふつうの知らせに上書きされずに残す時間 */
const ERROR_HOLD_MS = 8000;
let errorHoldUntil = 0;

/**
 * ステータスバーに知らせを出す。error は赤で出し、ERROR_HOLD_MS のあいだは操作の名前などのふつうの知らせで消えない
 * (× で消せる。次のエラーは上書きする)。
 */
export function notify(message: string, kind: "info" | "error" = "info", action: { label: string; run: () => void } | null = null): void {
  const now = Date.now();
  if (kind === "info" && ui.messageKind === "error" && ui.message && now < errorHoldUntil) return;
  ui.message = message;
  ui.messageKind = kind;
  ui.messageAction = action;
  errorHoldUntil = kind === "error" ? now + ERROR_HOLD_MS : 0;
}

export function dismissMessage(): void {
  ui.message = "";
  ui.messageAction = null;
  ui.messageKind = "info";
  errorHoldUntil = 0;
}

/**
 * 操作のあとツリーの視点をどう動かすか (TreeView が受け取って適用する)。
 * どれでも最後に、選択ノードが少しでも画面からはみ出していれば、はみ出した軸だけ中央へ動かす (端には寄せない)。
 * - step: ← → で隣の列へ。前の選択ノードが画面に収まっていれば、ちょうど 1 列分だけ横に動かす
 * - nearest / center: それ以外は動かさない
 * - jump: 合流で本体へ移った (← で戻ったとき元の視点に戻せるよう覚えておく)
 * - back: ← で元の合流スタブに戻った。覚えておいた視点に戻す
 * - anchor: 編集の前後で、選択ノードを画面上の同じ位置に置く (col/row は編集前の配置)
 * - place: 選択ノードを画面上の (x, y) に置く (ゴーストをクリックしたとき)
 */
export type Follow =
  | { kind: "step"; dir: 1 | -1; from: number }
  | { kind: "nearest" }
  | { kind: "center" }
  | { kind: "jump" }
  | { kind: "back" }
  | { kind: "anchor"; col: number; row: number }
  | { kind: "place"; x: number; y: number }
  /** 視点を動かさない (クリックで選んだ: 見えている所を選んだので、端でも動かすと分からなくなる) */
  | { kind: "stay" }
  /**
   * ノード (node) を元の配置 (col, row) と同じ画面位置に保つ (y があれば、その画面の高さ = ドラッグで置いた所)。
   * always でなければ、node が画面外 (一部でも) に出たときだけ動かす (並べ替え)。always なら常に同じ位置 (編集した所)。
   * どちらも選択ノードは追わない (関係ない所へ飛ばない。画面外なら「選択ノードへ」)
   */
  | { kind: "keep"; node: number; col: number; row: number; y?: number; always?: boolean };

/**
 * 開始局面ごとの棋譜。棋譜は開始局面ごとに 1 つで、どのタブで見ていても同じもの。
 * タブ (Session) は自分の棋譜を持って動かし、その開始局面を離れるとき (タブを移る・開始局面を切り替える) に写しをここへ置く。
 * その開始局面を見始めるとき (タブ・開始局面の切り替え) に、ここから写して持ってくる。
 * - 写しで受け渡すので、選んでいないタブの定跡を後ろで編集しても、見ているタブの棋譜は動かない。
 * - 置いた物は書き換えない (置き直すたびに新しい物)。Session は最後に置いた・持ってきた物を覚えておき、
 *   同じ物ならもう一度写さない (ほかの開始局面のタブから戻っただけなら、ツリーの選択をそのままにする)。
 * - 持つのは開始局面ごとに最後の 1 つ (手順の木と、読み込んだ棋譜のコメント・終局)。タブを閉じても残り、アプリを閉じるまで持つ
 *   (棋譜は定跡に属さない。Session や定跡は指さないので、閉じたタブの定跡は残らない)。
 */
interface KeptRecord {
  readonly record: MoveRecord;
  readonly pasted: { main: string[]; branches: string[][] } | null;
  readonly comments: Map<string, string>;
  readonly ends: Map<string, GameEnd>;
}
const keptRecords = new Map<string, KeptRecord>();

/** 開始局面が同じかを見る鍵 (SFEN の盤・手番・持ち駒。手数は見ない) */
const startKey = (sfen: string): string => sfen.split(" ").slice(0, 3).join(" ");

/** 手を足したときに呼ぶ (閲覧定跡を開いていれば評価値を入れる。referenceActions.ts が設定する) */
export const editHooks: {
  added: ((s: Session, command: Command, edges: ReturnType<typeof addedEdges>) => void) | null;
} = { added: null };

/** 読み込みの段階ごとに呼ぶ (画面を描き直す暇を作る) */
export type Progress = (stage: string) => Promise<void>;

export class Session {
  readonly history: History;
  root: number;
  readonly collapsed = new Set<number>();
  view!: TreeView;
  links!: TreeLinks;
  layout!: TreeLayout;
  cursor!: TreeCursor;
  /** 棋譜 (履歴) */
  readonly record = new MoveRecord();
  /** 視点の動かし方 (TreeView が読んで消す) */
  follow: Follow | null = null;
  private warningCache: BodyWarning[] | null = null;
  /** 局面 → 表示上の出現の数 (本体 + 合流スタブ) */
  private occurrenceCount = new Int32Array(0);
  /** 2 か所以上に出る局面 → 出現ノード */
  private groupNodes = new Map<number, number[]>();
  /**
   * 同一局面グループの色の番号 (局面 → 番号)。ツリーに現れた順に振り、一度振った番号は編集しても変えない
   * (近くのグループは続きの番号 = 離れた色相になり、色が付け変わることもない)。
   */
  private groupIndex = new Map<number, number>();
  /** 局面 → 割り込みコメントの列数 (コメントのある局面だけ) */
  private commentCols = new Map<number, number>();
  edgePawn: EdgePawnConflict[] | null = null;
  /** 直前に盤で指した手 (P キーで成・不成を入れ替える用) */
  lastBoardMove: { prefix: string[]; usi: string; alt: string; added: boolean; undoDepth: number } | null = null;
  /** 直前の「方針どおりに並べ直す」の結果 (サイドパネルに出す) */
  relayoutResult: { moved: number; remaining: number } | null = null;
  private labels = new Map<number, string>();
  private positions = new Map<number, Position>();
  /** まだどこにも保存していない新しい定跡 (連続対局の .sfen から作ったもの)。保存するまで未保存の扱い */
  unsavedNew = false;
  /** 全部作り直した回数と、増分で直した回数 (うち手の削除で外した・取り消しで戻した回数)、配置を全部やり直さずに済ませた回数 (テストと計測用) */
  readonly stats = { rebuilds: 0, incremental: 0, removed: 0, restored: 0, layoutExtended: 0, layoutResumed: 0, layoutFull: 0 };
  /** 局面の解析結果を変えるたびに増える (ツリーの評価値の描き直し用) */
  evalRevision = 0;
  /** タブを切り替えたときのツリーの視点 */
  treeView: { ox: number; oy: number; z: number } | null = null;
  /**
   * 棋譜が定跡の手順から外れたあと、同じ局面で定跡に合流しているとき: 合流した所までの棋譜 (moves) と、
   * ツリーの選択がそこへ着いた手順 (path)。ツリーの手順は棋譜と違うので、ここから先は差分で棋譜に足す。
   */
  private rejoin: { moves: string[]; path: string[] } | null = null;
  /** 合流している間の編集の前に覚えておく: 棋譜のいまの位置までの各手が定跡に無かったか (編集で消えた手を refollow で見分ける) */
  private offBookBefore: boolean[] | null = null;
  /** 貼り付けた棋譜の本線と分岐 (定跡に反映するときに分岐も足す) */
  private pasted: { main: string[]; branches: string[][] } | null = null;
  /**
   * 貼り付けた・開いた棋譜のコメント (KIF の `*`、CSA の `'` など。分岐も)。鍵は開始局面からその局面までの手順 (USI を空白でつなぐ)。
   * 定跡には入れない (読むだけ)。棋譜がその手順を通っている間だけ出す。次に棋譜を読み込むまで持つ。
   */
  private recordComments = new Map<string, string>();
  /**
   * 貼り付けた・開いた・追従で届いた棋譜の終局 (投了・千日手・時間切れ…。分岐も)。鍵は開始局面から終局の前までの手順。
   * 盤に現れる手ではないので、手順の最後に付く印として持ち、棋譜欄でその手順の最後の手の下に出す。
   */
  private recordEnds = new Map<string, GameEnd>();
  /** 開始局面ごとの棋譜の置き場 (keptRecords) に最後に置いた・そこから持ってきた物 */
  private kept: KeptRecord | null = null;
  /** 編集のたびに増える */
  private editRevision = 0;
  /** 表示の形 (ノード・つながり) が変わるたびに増える。手を消して外した表示を、取り消しで戻せるか見るのに使う */
  private shapeRevision = 0;
  /**
   * 手を消して増分で外した表示 (取り消しのときに同じものを戻す)。使えるのは消した直後の形のときだけなので、
   * 最後の 1 つだけを持ち、表示の形が変わったら捨てる (履歴にある削除の数だけ、外したノードの一覧を持ち続けない)
   */
  private removedView: { command: Command; record: RemovedView } | null = null;
  private reachCache: { revision: number; set: Uint8Array } | null = null;

  constructor(
    readonly book: Book,
    public name: string,
    public file?: FileRef,
  ) {
    this.history = new History(book);
    this.root = book.roots[0];
    this.rebuild();
  }

  static fromFile(name: string, bytes: Uint8Array, file?: FileRef): Session {
    if (/\.sfen$/i.test(name)) return Session.fromGames(name, bytes);
    const book = Book.fromSbkBytes(bytes);
    if (book.loadIssues.length) notify(`読み込みで ${book.loadIssues.length} 件の問題がありました`, "error");
    return new Session(book, name, file);
  }

  /** 段階ごとに progress を呼びながら読み込む (大きな定跡で固まって見えないように)。 */
  static async load(name: string, bytes: Uint8Array, file: FileRef | undefined, progress: Progress): Promise<Session> {
    if (/\.sfen$/i.test(name)) {
      await progress("連続対局から定跡を作っています…");
      return Session.fromGames(name, bytes);
    }
    await progress("ファイルを読み込み中…");
    const sbk = decodeSbk(bytes);
    await progress(`局面を索引中… (${sbk.stateCount} 局面)`);
    const book = Book.fromSbk(sbk);
    if (book.loadIssues.length) notify(`読み込みで ${book.loadIssues.length} 件の問題がありました`, "error");
    await progress("ツリーを組み立て中…");
    return new Session(book, name, file);
  }

  /**
   * 連続対局 (1 行 1 局の USI) から新しい定跡を作る。手はすべて足し、重み = 出現数。
   * ルート 10% 則 (仮): 通った対局がルートの 10% 未満の局面は畳んで見せる (表示だけ)。
   * 新しい定跡として扱う (元のファイルには書かず、保存するときに保存先を聞く。保存するまでは未保存)。
   */
  private static fromGames(name: string, bytes: Uint8Array): Session {
    const r = buildFromGames(new TextDecoder().decode(bytes));
    if (!r.games) throw new Error("対局が見つかりません (1 行 1 局の startpos moves … / position sfen … moves …)");
    const s = new Session(r.book, name.replace(/\.sfen$/i, ".sbk"));
    s.unsavedNew = true;
    for (const state of r.closed) s.collapsed.add(state);
    if (r.closed.length) s.relayout();
    const notes = [r.skipped ? `使わなかった行 ${r.skipped}` : "", r.illegal ? `指せない手で打ち切った対局 ${r.illegal}` : ""].filter(Boolean);
    notify(
      `${r.games} 局から定跡を作りました (重み = 出現数。${r.threshold} 局未満しか通らない局面は畳んで表示${notes.length ? `。${notes.join("、")}` : ""})`,
    );
    return s;
  }

  // ---- 表示の作り直し -------------------------------------------------------

  get rule(): BodyRule {
    return this.book.rule;
  }

  /** 表示の形 (ノード・つながり) が変わった: 手を消して外した表示は、もう戻せない */
  private shapeChanged(): void {
    this.shapeRevision++;
    this.removedView = null;
  }

  /** 全部作り直す (ファイルを開いたとき、増分で直せない編集のあと)。 */
  private rebuild(): void {
    this.stats.rebuilds++;
    this.shapeChanged();
    const book = this.book;
    // 前の表示の配列を使い回す (100 万局面で、作り直すたびに 70 MB ほどを取り直して捨てていた)
    this.view = unfold(book, this.root, undefined, { reuse: this.view });
    this.links = treeLinks(this.view, this.links);
    this.cursor = new TreeCursor(book, this.view, this.links);
    this.labels.clear();
    this.warningCache = null;
    this.recountGroups();
    this.recountComments();
    this.relayout();
  }

  /** 配置だけやり直す (折りたたみ・コメント・並べ替え・手の追加)。 */
  /**
   * 手を 1 つ足した・外した後の配置。その手より後に行を決めるノードだけやり直す (できなければ全部)。
   * 大きな定跡では全部の配置に数十 ms かかるので、手を足すたびに全部はやり直さない。
   */
  private relayoutFrom(change: LayoutChange): void {
    const collapsed = this.collapsed;
    const next = resumeLayout(this.layout, this.view, this.links.firstChild, this.links.nextSibling, change, {
      isCollapsed: collapsed.size ? (s) => collapsed.has(s) : undefined,
      commentColumns: this.commentCols.size ? this.commentColumnsByNode() : undefined,
    });
    if (!next) {
      this.relayout();
      return;
    }
    this.stats.layoutResumed++;
    this.layout = next;
    ui.revision++;
  }

  private relayout(): void {
    this.stats.layoutFull++;
    const view = this.view;
    const collapsed = this.collapsed;
    const cols = this.commentCols;
    this.layout = layoutTree(
      view,
      this.links.firstChild,
      this.links.nextSibling,
      {
        isCollapsed: collapsed.size ? (s) => collapsed.has(s) : undefined,
        commentColumns: cols.size ? this.commentColumnsByNode() : undefined,
      },
      this.layout,
    );
    ui.revision++;
  }

  /** コメントの割り込みの列数を、ノードの番号で引ける配列にする (コメントのある局面の本体ノードだけ 0 でない) */
  private commentColumnsByNode(): Uint8Array {
    const view = this.view;
    const out = new Uint8Array(view.size);
    for (const [state, k] of this.commentCols) {
      const n = view.bodyNode[state];
      if (n >= 0 && n < view.size) out[n] = Math.min(255, k);
    }
    return out;
  }

  private recountComments(): void {
    this.commentCols.clear();
    for (const [s, c] of this.book.comments()) {
      const k = Session.columnsOf(c);
      if (k > 0) this.commentCols.set(s, k);
    }
  }

  private static columnsOf(comment: string | undefined): number {
    const text = inlineComment(comment);
    return text ? Math.ceil((textUnits(text) * COMMENT_UNIT_PX + 12) / COL_W) : 0;
  }

  private recountGroups(): void {
    const view = this.view;
    const need = Math.max(this.book.stateCount, view.bodyNode.length);
    const count = this.occurrenceCount.length >= need ? this.occurrenceCount.fill(0) : new Int32Array(need);
    for (let i = 0; i < view.size; i++) {
      const k = view.kind[i];
      if ((k === NODE_BODY || k === NODE_MERGE) && view.state[i] >= 0) count[view.state[i]]++;
    }
    this.occurrenceCount = count;
    const groups = new Map<number, number[]>();
    for (let i = 0; i < view.size; i++) {
      const s = view.state[i];
      if (s < 0 || count[s] < 2 || (view.kind[i] !== NODE_BODY && view.kind[i] !== NODE_MERGE)) continue;
      const list = groups.get(s);
      if (list) list.push(i);
      else {
        groups.set(s, [i]);
        if (!this.groupIndex.has(s)) this.groupIndex.set(s, this.groupIndex.size);
      }
    }
    this.groupNodes = groups;
  }

  /**
   * 棋譜のいまの位置を、ツリーの上で辿り直す。pin / inBook は作り直す前のカーソルのもの
   * (スタブに留まっていたか、定跡の上を何手辿れていたか)。
   */
  private refollow(pin: boolean, inBook: number): void {
    const want = this.record.ply;
    const merged = this.rejoin;
    this.cursor = new TreeCursor(this.book, this.view, this.links);
    const done = this.followRecord(pin);
    // 定跡の手順が途中で切れた (その手を消した・取り消した): 消えた手の直前の局面へ、位置だけ戻す。
    // 棋譜は切らない (消えた手から先は、定跡に無い手として変化ごと残る。手を元に戻せば、また定跡の手になる)。
    let keep = -1;
    if (merged) {
      // 合流していた (ツリーの手順は棋譜と違う): 棋譜のいまの位置までの手のうち、この編集で定跡の手でなくなった最初の手の直前へ
      const was = this.offBookBefore;
      if (was) keep = this.offBookMoves(this.record.moves.slice(0, want)).findIndex((off, i) => off && !was[i]);
    } else if (done < Math.min(inBook, want)) keep = done;
    this.offBookBefore = null;
    if (keep >= 0) {
      this.record.seek(keep);
      this.followRecord(pin);
    }
  }

  /**
   * ツリーの選択を棋譜のいまの位置へ合わせる。定跡の手順から外れていても、いまの局面が定跡にあれば
   * そこを選ぶ (棋譜は実際の手順のまま)。定跡に無い局面なら、辿れた所に留まる。辿れた手数を返す。
   */
  private followRecord(pin = false): number {
    const want = this.record.current;
    const done = this.cursor.follow(want, pin);
    this.rejoin = null;
    if (done < want.length) {
      const state = this.book.findStateBySfen(this.sfen());
      const body = state >= 0 ? (this.view.bodyNode[state] ?? -1) : -1;
      if (body >= 0) {
        this.cursor.select(body);
        this.rejoin = { moves: want, path: [...this.cursor.path] };
      }
    }
    return done;
  }



  /** 選択ノードと、その祖先の配置 (編集の前後で視点を合わせる用)。 */
  private anchorChain(): Array<{ state: number; col: number; row: number }> {
    const out: Array<{ state: number; col: number; row: number }> = [];
    for (let n = this.cursor.node; n >= 0; n = this.view.parent[n]) {
      out.push({ state: this.view.state[n], col: this.layout.col[n], row: this.layout.row[n] });
    }
    return out;
  }

  /**
   * 編集した所 (手を消した・足した・設定した局面) の、編集前の画面上の位置。編集のあとはそこを同じ位置に保ち、
   * 選択ノードは追わない (選択ノードが元から画面外なら、そこへ行く意味が無い)。
   * 編集した所が決まらない編集 (棋譜の反映・方針の変更など) は null (選択ノードを同じ位置に置く)。
   */
  private editAnchor(c: Command): { state: number; col: number; row: number } | null {
    const state = Session.editStateOf(c);
    if (state === null) return null;
    const b = state < this.view.bodyNode.length ? this.view.bodyNode[state] : -1;
    return b >= 0 && this.layout.col[b] >= 0 ? { state, col: this.layout.col[b], row: this.layout.row[b] } : { state, col: -1, row: -1 };
  }

  private static editStateOf(c: Command): number | null {
    if (c instanceof AddMove || c instanceof DeleteMove || c instanceof SetMoveProps || c instanceof SetComment || c instanceof SetEvals || c instanceof ReorderMove) {
      return c.state;
    }
    if (c instanceof ClearEvals) return c.root;
    if (c instanceof AddLine) return c.start;
    if (c instanceof ReflectRecord) return null;
    if (c instanceof Batch) {
      for (const x of c.commands) {
        const s = Session.editStateOf(x);
        if (s !== null) return s;
      }
    }
    return null;
  }

  /** 編集のあとの視点: 編集した所を同じ画面位置に。編集前に見えていなければ動かさない */
  private followEdit(at: { state: number; col: number; row: number } | null, chain: Array<{ state: number; col: number; row: number }>): void {
    if (!at) {
      this.anchorTo(chain);
      return;
    }
    const b = at.state < this.view.bodyNode.length ? this.view.bodyNode[at.state] : -1;
    this.follow =
      at.col >= 0 && b >= 0 && this.layout.col[b] >= 0 ? { kind: "keep", node: b, col: at.col, row: at.row, always: true } : { kind: "stay" };
  }

  private anchorTo(chain: Array<{ state: number; col: number; row: number }>): void {
    const state = this.view.state[this.cursor.node];
    const a = chain.find((c) => c.state === state && c.col >= 0);
    this.follow = a ? { kind: "anchor", col: a.col, row: a.row } : { kind: "nearest" };
  }

  private changed(): void {
    this.editRevision++;
    this.evalRevision++;
    this.edgePawn = null;
    this.positions.clear();
    this.relayoutResult = null;
  }

  /** 編集を実行して表示を直す。増分で直せるものは直し、ほかは作り直す。 */
  run(command: Command): boolean {
    const chain = this.anchorChain();
    const at = this.editAnchor(command);
    const pre = this.prepare(command);
    try {
      this.history.run(command);
    } catch (e) {
      notify((e as Error).message, "error");
      return false;
    }
    this.changed();
    this.update(command, pre, false);
    this.revealSelection();
    this.followEdit(at, chain);
    // 表示を直したあとで棋譜の位置が消えた手の手前へ戻ることがある (選んでいる手を消したなど)。
    // いまの局面を見ている所 (前例・候補手) に、最後の状態で知らせ直す
    ui.revision++;
    notify(command.label);
    const edges = addedEdges(command);
    if (edges.length) editHooks.added?.(this, command, edges);
    return true;
  }

  /** 足した手 (command) に評価値を付け足す。手を取り消すと一緒に消える。 */
  attachEvals(command: Command, state: number, evals: SbkEval[]): void {
    if (this.history.attach(command, new SetEvals(state, evals))) this.evalsChanged();
  }

  /** 元に戻すを n 回 (「元に戻す」の右クリックの一覧で、n 番目の操作まで戻す) */
  undoSteps(n: number): void {
    const target = this.history.undoList()[n - 1];
    let done = 0;
    while (done < n && this.history.canUndo) {
      this.undo();
      done++;
    }
    if (done > 1 && target) notify(`元に戻す: ${done} 件 (${target.label} まで)`);
  }

  /** やり直すを n 回 (「やり直す」の右クリックの一覧で、n 番目の操作までやり直す) */
  redoSteps(n: number): void {
    const target = this.history.redoList()[n - 1];
    let done = 0;
    while (done < n && this.history.canRedo) {
      this.redo();
      done++;
    }
    if (done > 1 && target) notify(`やり直す: ${done} 件 (${target.label} まで)`);
  }

  undo(): void {
    const c = this.history.peekUndo();
    if (!c) return;
    const chain = this.anchorChain();
    const at = this.editAnchor(c);
    const pre = this.prepare(c);
    this.history.undo();
    this.changed();
    this.update(c, pre, true);
    this.revealSelection();
    this.followEdit(at, chain);
    ui.revision++;
    notify(`元に戻す: ${c.label}`);
  }

  redo(): void {
    const c = this.history.peekRedo();
    if (!c) return;
    const chain = this.anchorChain();
    const at = this.editAnchor(c);
    const pre = this.prepare(c);
    this.history.redo();
    this.changed();
    this.update(c, pre, false);
    this.revealSelection();
    this.followEdit(at, chain);
    ui.revision++;
    notify(`やり直す: ${c.label}`);
  }

  /** 増分の更新に、実行前の情報が要るものを集める。 */
  private prepare(c: Command): Prepared {
    const pre: Prepared = { stateCount: this.book.stateCount };
    this.offBookBefore = this.rejoin ? this.offBookMoves(this.record.current) : null;
    if (c instanceof ReorderMove) {
      const b = this.view.bodyNode[c.state];
      if (b >= 0) {
        pre.codes = [];
        for (let ch = this.links.firstChild[b]; ch >= 0; ch = this.links.nextSibling[ch]) {
          pre.codes.push([ch, this.book.codeOf(c.state, this.view.moveIndex[ch])]);
        }
      }
    } else if (c instanceof SetComment) {
      pre.comment = this.commentCols.get(c.state) ?? 0;
    } else if (c instanceof DeleteMove) {
      // 消す手の表示ノード (取り消しのときは、まだ手が無いので見つからない)
      const b = c.state < this.view.bodyNode.length ? this.view.bodyNode[c.state] : -1;
      const index = this.book.findMove(c.state, c.usi);
      if (b >= 0 && index >= 0) {
        for (let ch = this.links.firstChild[b]; ch >= 0; ch = this.links.nextSibling[ch]) {
          if (this.view.moveIndex[ch] === index) {
            pre.removed = { node: ch, index };
            break;
          }
        }
      }
    }
    return pre;
  }

  private update(c: Command, pre: Prepared, undone: boolean): void {
    // 方針を変えると、本体の指定が使えない局面 (方針どおりの出現が本体) は動く。そういう局面が無ければ警告だけ数え直す
    if (c instanceof SetMoveProps || c instanceof SetEvals || c instanceof ReplaceAllEvals || c instanceof ClearEvals || c instanceof SetHeader || (c instanceof SetRule && this.view.fallback === 0)) {
      // 並びも局面も変わらない
      if (c instanceof SetRule) this.warningCache = null;
      if (c instanceof SetEvals || c instanceof ReplaceAllEvals || c instanceof ClearEvals) this.evalRevision++;
      ui.revision++;
      return;
    }
    if (c instanceof SetComment) {
      const k = Session.columnsOf(this.book.comment(c.state));
      if (k > 0) this.commentCols.set(c.state, k);
      else this.commentCols.delete(c.state);
      if (k !== pre.comment) this.relayout();
      else ui.revision++;
      return;
    }
    if (c instanceof ReorderMove && pre.codes && this.orderIndependent()) {
      this.reorderIncremental(c.state, pre.codes);
      return;
    }
    if (c instanceof AddMove && !undone && this.appendIncremental(c.state, c.usi, pre.stateCount)) return;
    if (c instanceof AddMove && undone && this.popIncremental(c.state, c.usi)) return;
    if (c instanceof DeleteMove && !undone && pre.removed && this.removeIncremental(c, pre.removed.node, pre.removed.index)) return;
    if (c instanceof DeleteMove && undone && this.restoreIncremental(c)) return;
    const pin = this.cursor.onStub;
    const inBook = c instanceof ReflectRecord ? 0 : this.cursor.path.length;
    this.rebuild();
    this.refollow(pin, inBook);
  }

  /**
   * 候補の並びを変えても本体が動かないか。本体の指定が使えず方針どおりの出現にした局面は、同じ手数の出現が
   * あると候補の並びで本体が変わりうる。その局面が 1 か所にしか出ないなら、並びを変えても同じ。
   */
  private orderIndependent(): boolean {
    const states = this.view.fallbackStates;
    if (!states.length) return true;
    for (const s of states) if (this.occurrences(s).length > 1) return false;
    // 循環スタブも、その局面へ入る枝 (方針どおりの出現の候補になりうる)
    const set = new Set(states);
    const view = this.view;
    for (let i = 0; i < view.size; i++) if (view.kind[i] === NODE_LOOP && set.has(view.state[i])) return false;
    return true;
  }

  /** 候補の並べ替え: 本体ノードの子を繋ぎ直す (本体がすべて指定どおりなら、ほかは変わらない)。 */
  private reorderIncremental(state: number, codes: Array<[number, number]>): void {
    const b = this.view.bodyNode[state];
    const m = this.book.moveCount(state);
    const order: Array<[number, number]> = [];
    for (const [node, code] of codes) {
      let i = 0;
      while (i < m && this.book.codeOf(state, i) !== code) i++;
      this.view.moveIndex[node] = i;
      order.push([node, i]);
    }
    order.sort((a, b2) => a[1] - b2[1]);
    this.stats.incremental++;
    this.shapeChanged();
    relinkChildren(
      this.links,
      b,
      order.map(([n]) => n),
    );
    this.labels.clear();
    this.relayout();
  }

  /**
   * 手の追加: 本体ノードの最後の子として表示ノードを 1 つ足す。全部作り直したときと同じ形になる場合だけ。
   * 足せなければ false (全部作り直す)。
   */
  private appendIncremental(state: number, usi: string, oldStateCount: number): boolean {
    const book = this.book;
    const view = this.view;
    const b = view.bodyNode[state];
    if (b < 0 || this.collapsed.has(state)) return false;
    const k = book.findMove(state, usi);
    if (k !== book.moveCount(state) - 1) return false;
    const last = this.links.lastChild[b];
    if (last >= 0 && view.moveIndex[last] !== k - 1) return false;
    const t = book.nextOf(state, k);
    if (t < 0) return false;
    let kind: number;
    // 祖先 (いま辿っている枝の上) に戻る手は循環
    let loop = false;
    for (let n = b; n >= 0; n = view.parent[n]) {
      if (view.state[n] === t) {
        loop = true;
        break;
      }
    }
    // 表示されている局面への手: 本体の指定が使えない局面があると、足した手で方針どおりの出現が変わりうる。
    // 変わらないのは、そういう局面がどれも 1 か所にしか出ず (方針どおりの出現がそこしか無い)、手の先がそういう局面でないとき
    if (view.fallback > 0 && t < view.bodyNode.length && view.bodyNode[t] >= 0) {
      if (view.fallbackStates.includes(t) || !this.orderIndependent()) return false;
    }
    if (loop) kind = NODE_LOOP;
    else if (t >= oldStateCount || (view.bodyNode[t] < 0 && book.moveCount(t) === 0)) {
      // 新しい局面 (か、どこにも表示されていない子のない局面): ここが本体
      kind = NODE_BODY;
    } else if (view.bodyNode[t] >= 0) {
      // 既にある局面: 本体の指定がこの手でなければ、ここは合流スタブ
      if (book.bodyParent[t] === state) return false;
      kind = NODE_MERGE;
    } else return false;
    ensureStates(view, book.stateCount);
    this.stats.incremental++;
    this.shapeChanged();
    // 警告は合流スタブだけで決まる (bodyWarnings)。足したのが合流スタブでなければ変わらない
    // (大きな定跡では数え直しに 1 回 20 ms ほどかかるので、要らないときは数え直さない)
    const node = appendNode(view, t, b, k, kind);
    if (kind === NODE_MERGE) this.warnStubAdded(node);
    appendLink(this.links, node, b);
    if (kind === NODE_BODY) {
      view.bodyNode[t] = node;
      // 取り消した手で作ってあった局面に、別の手で着いた: 本体の指定 (前の手) は使えず、方針どおり (ここだけ) の出現が本体
      if (book.bodyParent[t] !== state) {
        view.fallback++;
        view.fallbackStates.push(t);
      }
    }
    // 同一局面のグループ
    if (this.occurrenceCount.length < book.stateCount) {
      const grown = new Int32Array(nextCapacity(this.occurrenceCount.length, book.stateCount));
      grown.set(this.occurrenceCount);
      this.occurrenceCount = grown;
    }
    if (kind !== NODE_LOOP) {
      const c = ++this.occurrenceCount[t];
      if (c === 2) {
        this.groupNodes.set(t, [view.bodyNode[t], node]);
        if (!this.groupIndex.has(t)) this.groupIndex.set(t, this.groupIndex.size);
      }
      else if (c > 2) this.groupNodes.get(t)!.push(node);
    }
    // 葉に最初の子を足しただけなら、配置は子を右隣に置くだけで済むことがある (全部やり直したときと同じになる場合だけ)。
    // コメントの割り込みがある配置でも、親と足した手にコメントが無ければ使える
    const commented = this.commentCols.size > 0;
    const extended = last < 0 && !(commented && (this.commentCols.has(state) || this.commentCols.has(t))) ? extendLeaf(this.layout, view, node, b) : null;
    if (extended) {
      this.stats.layoutExtended++;
      this.layout = extended;
      ui.revision++;
    } else this.relayoutFrom({ parent: b, prev: this.links.prevSibling[node], resume: node, inserted: node });
    return true;
  }

  /** 直前に足した手の取り消し: 末尾の表示ノードがその手なら外す。 */
  private popIncremental(state: number, usi: string): boolean {
    const view = this.view;
    const node = view.size - 1;
    const b = view.bodyNode[state];
    if (node <= 0 || b < 0 || view.parent[node] !== b || this.links.lastChild[b] !== node) return false;
    if (this.links.firstChild[node] >= 0) return false;
    if (this.book.findMove(state, usi) >= 0) return false;
    if (view.moveIndex[node] !== this.book.moveCount(state)) return false;
    const t = view.state[node];
    if (view.kind[node] === NODE_BODY) {
      // 本体を外すのは、ほかに出ない局面だけ (出るなら、そこが新しい本体になる)
      if (this.occurrenceCount[t] > 1) return false;
      const at = view.fallbackStates.indexOf(t);
      if (at >= 0) {
        view.fallbackStates.splice(at, 1);
        view.fallback--;
      }
    } else if (view.fallback > 0 && t >= 0) {
      // 合流・循環の手を外す: 足すときと同じく、本体の指定が使えない局面の、方針どおりの出現が変わりうる
      if (view.fallbackStates.includes(t) || !this.orderIndependent()) return false;
    }
    this.stats.incremental++;
    this.shapeChanged();
    if (view.kind[node] === NODE_MERGE) this.warnStubRemoved(node);
    const pin = this.cursor.onStub && this.cursor.node !== node;
    const inBook = this.cursor.path.length;
    const prev = this.links.prevSibling[node];
    removeLastLink(this.links, node, b);
    if (view.kind[node] !== NODE_LOOP && t >= 0) {
      const c = --this.occurrenceCount[t];
      const list = this.groupNodes.get(t);
      if (list) {
        if (c < 2) this.groupNodes.delete(t);
        else list.splice(list.indexOf(node), 1);
      }
    }
    popNode(view);
    this.labels.delete(node);
    this.refollow(pin, inBook);
    this.relayoutFrom({ parent: b, prev, resume: -1, removed: [node] });
    return true;
  }

  /**
   * 手の削除: その手の表示ノード (child) から下を表示から外す。全部作り直したときと同じ形になる場合だけ。
   * 外せなければ false (全部作り直す)。
   *
   * 全部作り直すと、消した手の先は、ほかの出現が無い局面ごと消え、ほかは何も変わらない。そうなるのは:
   * - 本体がすべて指定どおり (fallback が 0。指定の使えない局面は、手を消すと方針どおりの出現が変わりうる)
   * - 外す所に本体がある局面は、ほかの所に出ない (出ると、そこが新しい本体になって続きが付く)
   * 外したノードは番号を詰めずに NODE_GONE にする (ほかの配列の番号を振り直さない)。
   */
  private removeIncremental(c: DeleteMove, child: number, index: number): boolean {
    const view = this.view;
    const links = this.links;
    if (view.fallback > 0) return false;
    const b = view.parent[child];
    if (b < 0 || view.bodyNode[c.state] !== b) return false;
    // 外すノード (child から下)
    const nodes: number[] = [];
    const stack = [child];
    while (stack.length) {
      const n = stack.pop()!;
      nodes.push(n);
      for (let ch = links.firstChild[n]; ch >= 0; ch = links.nextSibling[ch]) stack.push(ch);
    }
    const inside = new Map<number, number>();
    for (const n of nodes) {
      const k = view.kind[n];
      const s = view.state[n];
      if ((k === NODE_BODY || k === NODE_MERGE) && s >= 0) inside.set(s, (inside.get(s) ?? 0) + 1);
    }
    for (const n of nodes) {
      if (view.kind[n] === NODE_BODY && this.occurrenceCount[view.state[n]] !== inside.get(view.state[n])) return false;
    }
    this.stats.incremental++;
    this.stats.removed++;
    const pin = this.cursor.onStub;
    const inBook = this.cursor.path.length;
    const record: RemovedView = {
      revision: 0,
      child,
      parent: b,
      index,
      prev: links.prevSibling[child],
      next: links.nextSibling[child],
      nodes,
      kinds: Uint8Array.from(nodes, (n) => view.kind[n]),
      warnings: this.warningCache,
      groups: new Map([...inside.keys()].map((s) => [s, this.groupNodes.get(s)?.slice()])),
    };
    detachChild(links, child, b);
    for (let ch = links.firstChild[b]; ch >= 0; ch = links.nextSibling[ch]) if (view.moveIndex[ch] > index) view.moveIndex[ch]--;
    for (const n of nodes) {
      const k = view.kind[n];
      const s = view.state[n];
      if ((k === NODE_BODY || k === NODE_MERGE) && s >= 0) {
        const left = --this.occurrenceCount[s];
        const list = this.groupNodes.get(s);
        if (list) {
          if (left < 2) this.groupNodes.delete(s);
          else list.splice(list.indexOf(n), 1);
        }
      }
      if (k === NODE_BODY) view.bodyNode[s] = -1;
      view.kind[n] = NODE_GONE;
      this.labels.delete(n);
    }
    // 警告: 本体を外した局面のものは消える。外した合流スタブが「方針に合う出現」だった局面は数え直す
    const list = this.warningCache;
    if (list) {
      if (list.some((w) => view.kind[w.bodyNode] !== NODE_GONE && view.kind[w.preferredNode] === NODE_GONE)) this.warningCache = null;
      else {
        const kept = list.filter((w) => view.kind[w.bodyNode] !== NODE_GONE);
        if (kept.length !== list.length) this.warningCache = kept;
      }
    }
    this.shapeChanged();
    record.revision = this.shapeRevision;
    this.removedView = { command: c, record };
    this.refollow(pin, inBook);
    this.relayoutFrom({ parent: b, prev: record.prev, resume: record.next, removed: nodes });
    return true;
  }

  /** 手の削除の取り消し: 消した直後の形のままなら、外したノードをそのまま戻す。戻せなければ false (全部作り直す) */
  private restoreIncremental(c: DeleteMove): boolean {
    const held = this.removedView;
    this.removedView = null;
    const r = held && held.command === c ? held.record : null;
    if (!r || r.revision !== this.shapeRevision) return false;
    const view = this.view;
    const links = this.links;
    this.stats.incremental++;
    this.stats.restored++;
    const pin = this.cursor.onStub;
    const inBook = this.cursor.path.length;
    for (let ch = links.firstChild[r.parent]; ch >= 0; ch = links.nextSibling[ch]) if (view.moveIndex[ch] >= r.index) view.moveIndex[ch]++;
    attachBetween(links, r.child, r.parent, r.prev, r.next);
    for (let j = 0; j < r.nodes.length; j++) {
      const n = r.nodes[j];
      const k = r.kinds[j];
      const s = view.state[n];
      view.kind[n] = k;
      if ((k === NODE_BODY || k === NODE_MERGE) && s >= 0) this.occurrenceCount[s]++;
      if (k === NODE_BODY) view.bodyNode[s] = n;
    }
    for (const [s, list] of r.groups) {
      if (list) this.groupNodes.set(s, list);
      else this.groupNodes.delete(s);
    }
    this.warningCache = r.warnings;
    this.shapeChanged();
    this.refollow(pin, inBook);
    this.relayoutFrom({ parent: r.parent, prev: r.prev, resume: r.child, inserted: r.child });
    return true;
  }

  /** ほかの定跡の局面 (hashes = Book.hashesOf) が、この定跡の開始局面か。 */
  isRootPosition(hashes: readonly [number, number, number, number]): boolean {
    const s = this.book.findByHashes(...hashes);
    return s >= 0 && this.book.rootSfen.has(s);
  }

  /** ほかの定跡の局面 (hashes = Book.hashesOf) が、この定跡でルートから辿れるか。 */
  hasPosition(hashes: readonly [number, number, number, number]): boolean {
    const s = this.book.findByHashes(...hashes);
    if (s < 0) return false;
    if (this.reachCache?.revision !== this.editRevision) this.reachCache = { revision: this.editRevision, set: this.book.reachable() };
    return this.reachCache.set[s] === 1;
  }

  /** 開始局面 (ルート) の一覧。ツリーはそのうち 1 つ (root) から見る */
  rootsList(): Array<{ state: number; name: string; current: boolean }> {
    return this.book.roots.map((state) => ({ state, name: rootName(this.book.rootSfen.get(state)!), current: state === this.root }));
  }

  /** 定跡のほかの開始局面か (ツリーのノードに印を付ける) */
  isOtherRoot(state: number): boolean {
    return state !== this.root && this.book.rootSfen.has(state);
  }

  /**
   * ツリーを別の開始局面から見る。棋譜は開始局面ごとに 1 つなので、その開始局面の棋譜に替える
   * (まだ無ければ空から)。いまの棋譜は、いまの開始局面の棋譜として残る。畳んだ枝はそのまま。
   */
  setRoot(state: number): void {
    if (state === this.root || !this.book.rootSfen.has(state)) return;
    this.keepRecord();
    this.root = state;
    if (!this.takeRecord()) {
      this.record.clear();
      this.pasted = null;
      this.recordComments = new Map();
      this.recordEnds = new Map();
      this.kept = null;
    }
    this.rejoin = null;
    this.rebuild();
    this.followRecord();
    this.moved({ kind: "center" });
    notify(`開始局面を切り替えました: ${rootName(this.rootSfen)}`);
  }

  /** 同じ局面の出現 (本体と合流スタブ)。1 か所だけなら空 */
  occurrences(state: number): number[] {
    return this.groupNodes.get(state) ?? [];
  }

  /** 同一局面グループの色 (2 か所以上に出る局面だけ。ほかは null) */
  groupColorOf(state: number): string | null {
    if (state < 0 || state >= this.occurrenceCount.length || this.occurrenceCount[state] < 2) return null;
    const k = this.groupIndex.get(state);
    return k === undefined ? null : groupColor(k);
  }

  /**
   * 合流スタブを 1 つ足したあとの警告 (全部数え直したときと同じになる)。
   * 警告は局面ごとに「いちばん方針に合うスタブ」が本体より方針に合うときに出る。足したスタブがそれに代わるかだけ見ればよい。
   * 変わるときは新しい配列にする (サイドパネルは配列が同じなら一覧を作り直さない)。
   */
  private warnStubAdded(stub: number): void {
    const list = this.warningCache;
    if (!list) return;
    const view = this.view;
    const s = view.state[stub];
    const body = view.bodyNode[s];
    if (body < 0) {
      this.warningCache = null;
      return;
    }
    const longest = this.rule === "longest";
    const sd = view.depth[stub];
    const i = list.findIndex((w) => w.state === s);
    if (i >= 0) {
      const cur = list[i];
      if (longest ? sd <= cur.preferredDepth : sd >= cur.preferredDepth) return;
      const next = list.slice();
      next[i] = { ...cur, preferredNode: stub, preferredDepth: sd };
      this.warningCache = next;
      return;
    }
    const bd = view.depth[body];
    if (longest ? sd <= bd : sd >= bd) return;
    const w: BodyWarning = { state: s, bodyNode: body, bodyDepth: bd, preferredNode: stub, preferredDepth: sd };
    let at = 0;
    while (at < list.length && (list[at].bodyDepth - bd || list[at].state - s) < 0) at++;
    this.warningCache = [...list.slice(0, at), w, ...list.slice(at)];
  }

  /** 合流スタブを外す前に呼ぶ。警告に出ているスタブを外すときだけ数え直す (ほかは何も変わらない) */
  private warnStubRemoved(stub: number): void {
    if (this.warningCache?.some((w) => w.preferredNode === stub)) this.warningCache = null;
  }

  get warnings(): BodyWarning[] {
    if (!this.warningCache) this.warningCache = bodyWarnings(this.view, this.rule);
    return this.warningCache;
  }

  // ---- いまの局面 ---------------------------------------------------------

  /** いまの局面までの手順 (棋譜のいまの位置まで) */
  get moves(): string[] {
    return this.record.current;
  }

  /** いまの位置のうち、定跡に無い手の数 (盤で指したがツリーに追加しなかった手) */
  get outOfBook(): number {
    return this.rejoin ? 0 : this.record.ply - this.cursor.path.length;
  }

  /** いまの局面が定跡に無い (盤で指したがツリーに追加しなかった手の先)。この間、ツリーでは何も選ばない */
  get outsideBook(): boolean {
    return this.outOfBook > 0;
  }

  get rootSfen(): string {
    return this.book.rootSfen.get(this.root)!;
  }

  pathOf(moves: readonly string[]): BookPath {
    return { rootSfen: this.rootSfen, moves };
  }

  /** いまの局面の定跡の state (定跡に無い局面なら -1) */
  get state(): number {
    return this.outOfBook > 0 ? -1 : this.cursor.state;
  }

  sfen(): string {
    return pathToSfen(this.pathOf(this.moves));
  }

  position(): Position {
    return Position.newBySFEN(this.sfen())!;
  }

  /**
   * 定跡上の局面の tsshogi Position (表示用にキャッシュする)。
   * 手の文字は labels に覚えるので、ここに要るのは「いま文字を作っているノードの親と、その親」だけ
   * (列ごとに描くので、見えている行数の 2 倍ほど)。1 つ約 3 KB あるので、上限を超えたら古いものから捨てる。
   */
  positionOfState(state: number): Position {
    let p = this.positions.get(state);
    if (!p) {
      if (this.positions.size >= POSITION_CACHE) this.positions.delete(this.positions.keys().next().value!);
      p = Position.newBySFEN(`${this.book.sfenOf(state)} 1`)!;
      this.positions.set(state, p);
    }
    return p;
  }

  /** 表示ノードの指し手の日本語 (▲△なし、「同　銀」)。 */
  label(node: number): string {
    let s = this.labels.get(node);
    if (s !== undefined) return s;
    const view = this.view;
    const p = view.parent[node];
    if (p < 0) {
      s = "開始局面";
    } else {
      const ps = view.state[p];
      const usi = this.book.usiOf(ps, view.moveIndex[node]);
      const position = this.positionOfState(ps);
      const move = position.createMoveByUSI(usi);
      let last: Move | undefined;
      const gp = view.parent[p];
      if (gp >= 0) last = this.positionOfState(view.state[gp]).createMoveByUSI(this.book.usiOf(view.state[gp], view.moveIndex[p])) ?? undefined;
      s = move ? japaneseMove(position, move, last) : usi;
    }
    // 見たノードの分だけ増えるので、増えすぎたら捨てる (また作ればよい)
    if (this.labels.size >= LABEL_CACHE) this.labels.clear();
    this.labels.set(node, s);
    return s;
  }

  /** 局面から指せる手の日本語 (▲△つき) を並べる。 */
  movesJa(state: number, usis: readonly string[]): string {
    const position = this.positionOfState(state);
    return usis
      .map((u) => {
        const m = position.createMoveByUSI(u);
        return m ? japaneseMove(position, m, undefined, { mark: true }) : u;
      })
      .join(" ");
  }

  // ---- 移動 -------------------------------------------------------------
  // ツリーで動いたら、棋譜はその手順へ goTo する (履歴の途中なら位置だけ動き、違えば先を置き換える)。

  private moved(follow: Follow | null): void {
    this.lastBoardMove = null;
    this.follow = follow;
    this.revealSelection();
    ui.revision++;
  }

  /**
   * 選択ノード (と、合流で移る前のスタブ) が畳んだ枝の中にあれば、その祖先を開く (makebook-gui の reveal と同じ)。
   * 畳んだノードに → で入る・棋譜欄や一覧から畳んだ枝の中へ移るときに、選択が見えないまま残らないように。
   * 畳んだノードそのものを選んでいるときは開かない。開いたら true。
   */
  private revealSelection(): boolean {
    if (!this.collapsed.size) return false;
    let opened = false;
    for (const start of [this.cursor.node, this.cursor.arrival]) {
      if (start < 0) continue;
      for (let n = this.view.parent[start]; n >= 0; n = this.view.parent[n]) {
        if (this.collapsed.delete(this.view.state[n])) opened = true;
      }
    }
    if (opened) this.relayout();
    return opened;
  }

  private syncRecord(): void {
    const r = this.rejoin;
    const path = this.cursor.path;
    if (r && path.length >= r.path.length && r.path.every((usi, i) => path[i] === usi)) {
      // 合流した所から先へ進んだ・戻った: 実際の手順にその差分を足す
      this.record.goTo([...r.moves, ...path.slice(r.path.length)]);
      return;
    }
    this.rejoin = null;
    this.record.goTo(path);
  }

  /** クリックで選ぶ。 */
  /** stay: クリックで選んだ (合流で本体へ移ったとき以外は視点を動かさない) */
  select(node: number, place?: { x: number; y: number }, opts: { stay?: boolean } = {}): void {
    this.cursor.select(node);
    this.syncRecord();
    this.moved(
      this.cursor.arrival >= 0 ? { kind: "jump" } : place ? { kind: "place", ...place } : opts.stay ? { kind: "stay" } : { kind: "nearest" },
    );
  }

  /** 合流スタブでも本体へ移らずに選ぶ。 */
  selectPinned(node: number): void {
    this.cursor.selectPinned(node);
    this.syncRecord();
    this.moved({ kind: "nearest" });
  }

  left(): void {
    // 定跡に無い局面と、合流した局面からは、実際の手順を 1 手戻る
    if (this.outOfBook > 0 || (this.rejoin && this.cursor.arrival < 0 && this.cursor.path.length === this.rejoin.path.length)) {
      this.seek(this.record.ply - 1);
      return;
    }
    const from = this.cursor.node;
    const back = this.cursor.arrival >= 0;
    if (!this.cursor.left()) return;
    this.syncRecord();
    this.moved(back ? { kind: "back" } : { kind: "step", dir: -1, from });
  }

  /** 第 1 候補 (最善手) へ。履歴の続きと同じ手なら履歴はそのまま、違えばそこから先を置き換える。 */
  right(): void {
    // 定跡に無い局面にいるときは、ツリーの上で進む先が無い (履歴は棋譜欄で動かす)
    if (this.outOfBook > 0) return;
    const from = this.cursor.node;
    if (!this.cursor.right()) return;
    this.syncRecord();
    this.moved(this.cursor.arrival >= 0 ? { kind: "jump" } : { kind: "step", dir: 1, from });
  }

  up(): void {
    if (this.outOfBook > 0 || !this.cursor.up()) return;
    this.syncRecord();
    this.moved({ kind: "nearest" });
  }

  down(): void {
    if (this.outOfBook > 0 || !this.cursor.down()) return;
    this.syncRecord();
    this.moved({ kind: "nearest" });
  }

  /** 棋譜 (履歴) の ply 手目の局面へ。履歴は変えない。 */
  seek(ply: number): void {
    const target = Math.max(0, Math.min(this.record.length, ply));
    if (target === this.record.ply) return;
    const before = this.cursor.node;
    const step = target - this.record.ply;
    this.record.seek(target);
    this.followRecord();
    const node = this.cursor.node;
    let follow: Follow | null;
    if (this.cursor.arrival >= 0) follow = { kind: "jump" };
    else if (node === before) follow = null;
    else if ((step === 1 || step === -1) && this.view.parent[node] === before) follow = { kind: "step", dir: 1, from: before };
    else if ((step === 1 || step === -1) && this.view.parent[before] === node) follow = { kind: "step", dir: -1, from: before };
    else follow = { kind: "center" };
    this.moved(follow);
  }

  /** 手順の局面へ (棋譜の貼り付けなど)。履歴はその手順へ goTo する。 */
  goToMoves(moves: readonly string[]): void {
    this.record.goTo(moves);
    this.followRecord();
    this.moved({ kind: "center" });
  }

  /**
   * 棋譜 (履歴) をまるごと差し替えて ply 手目の局面へ (前例の対局を開く)。定跡には足さない。
   * ツリーの選択は定跡にある所まで辿り、その先は定跡に無い手として履歴に持つ。
   */
  openRecord(
    moves: readonly string[],
    ply: number,
    variations: readonly (readonly string[])[] = [],
    /** 棋譜のコメント (手順を空白でつないだ鍵 → コメント)。前の棋譜のコメントは捨てる */
    comments: Map<string, string> = new Map(),
    /** 棋譜の終局 (終局の前までの手順を空白でつないだ鍵 → 終局)。前の棋譜の終局は捨てる */
    ends: Map<string, GameEnd> = new Map(),
  ): void {
    this.pasted = null;
    this.recordComments = comments;
    this.recordEnds = ends;
    // 読み込んだ棋譜が新しい本譜。棋譜の変化もそのまま変化に
    this.record.reset([moves, ...variations], ply);
    this.followRecord();
    this.moved({ kind: "center" });
  }

  /** 棋譜を空にする (本譜・変化・読み込んだ棋譜のコメントを捨てて開始局面へ。定跡はそのまま) */
  clearRecord(): void {
    this.pasted = null;
    this.recordComments = new Map();
    this.recordEnds = new Map();
    this.record.clear();
    this.followRecord();
    this.moved({ kind: "center" });
  }

  /** いまの手順を本譜にする (棋譜欄の「この手順を本譜にする」) */
  promoteRecord(): void {
    this.record.promote();
    ui.revision++;
  }

  /** 棋譜欄で手順 (本譜・変化のどこか) の局面を選んだとき。いまの手順の中なら位置だけ動かす */
  goToRecordPath(path: readonly string[]): void {
    if (this.record.isPrefix(path)) this.seek(path.length);
    else this.goToMoves(path);
  }

  /**
   * 盤で指した手 (候補手の表・検討欄で選んだ手も)。定跡にあれば進み、無ければ設定に従ってツリーに追加する。
   * 視点は、選択ノードが画面から外れるときだけ動かす (← → のように 1 列ずらすことはしない。2026-11-18)。
   */
  play(usi: string, alt?: string): void {
    const prefix = this.moves;
    const state = this.state;
    const from = this.cursor.node;
    let added = false;
    const undoDepth = this.history.depth;
    if (state >= 0 && this.book.findMove(state, usi) >= 0) {
      this.cursor.goChild(usi);
      this.syncRecord();
      this.follow = this.cursor.arrival >= 0 ? { kind: "jump" } : { kind: "nearest" };
      this.revealSelection();
      ui.revision++;
    } else if (state >= 0 && ui.addToTree) {
      // 畳んだノードから指したら開く (足した手が見えるように。開いてから足すと表示を増分で直せる)
      if (this.collapsed.delete(state)) this.relayout();
      if (!this.run(new AddMove(state, usi))) return;
      added = true;
      // 足した手へ進む (表示は増分で直してあるので、ツリーの子として見つかる)
      if (this.cursor.goChild(usi)) this.syncRecord();
      else {
        this.record.goTo([...prefix, usi]);
        this.followRecord();
      }
      this.follow = this.cursor.arrival >= 0 ? { kind: "jump" } : { kind: "nearest" };
      this.revealSelection();
      ui.revision++;
    } else {
      // 定跡に無い手。指した先の局面が定跡にあれば合流する
      this.record.goTo([...prefix, usi]);
      this.followRecord();
      this.follow = this.cursor.node === from ? null : { kind: "nearest" };
      this.revealSelection();
      ui.revision++;
    }
    this.lastBoardMove = alt ? { prefix, usi, alt, added, undoDepth } : null;
  }

  /**
   * 数字キー: 候補手の上から選んだ手 (usis。先頭が最善) のうち、定跡に無いものをその順で下に足し (Undo 1 回分)、最善の手へ進む。
   * 定跡にある手は、並びも含めてそのまま。視点は → と同じく 1 列ずらす (選択ノードが画面の同じ横位置に留まる)。
   * 足した手の数を返す (定跡に無い局面なら -1)。
   */
  addCandidatesAndGo(usis: readonly string[], label: string): number {
    const state = this.state;
    if (state < 0 || !usis.length) return -1;
    const prefix = this.moves;
    const missing = usis.filter((usi) => this.book.findMove(state, usi) < 0);
    // 畳んだノードから足したら開く (足した手が見えるように。開いてから足すと表示を増分で直せる)
    if (this.collapsed.delete(state)) this.relayout();
    if (missing.length && !this.run(new Batch(label, missing.map((usi) => new AddMove(state, usi))))) return -1;
    // 表示を作り直すとノードの番号が変わるので、足したあとのいまのノード
    const from = this.cursor.node;
    if (this.cursor.goChild(usis[0])) this.syncRecord();
    else {
      this.record.goTo([...prefix, usis[0]]);
      this.followRecord();
    }
    this.moved(this.cursor.arrival >= 0 ? { kind: "jump" } : { kind: "step", dir: 1, from });
    return missing.length;
  }

  /**
   * X: 先後を入れ替えた局面 (盤を 180° 回して先手と後手の駒・持ち駒を入れ替え、手番も入れ替える) がツリーにあれば選び、
   * 棋譜をそこまでの手順 (本体の手順) にする。無ければ知らせるだけ。
   */
  showFlipped(): void {
    if (!this.showPosition(flipSfen(this.sfen()))) notify("先後を入れ替えた局面はツリーにありません");
  }

  /** P キー: 直前に盤で指した手の成・不成を入れ替える。 */
  togglePromotion(): void {
    const last = this.lastBoardMove;
    if (!last) return;
    if (this.moves.join(" ") !== [...last.prefix, last.usi].join(" ")) return;
    if (last.added && this.history.depth === last.undoDepth + 1) {
      // 新しく作った手なら、手ごと差し替える (Undo 1 回分)。指し直しなので、取り消した手は棋譜にも残さない
      this.undo();
      this.record.truncate(last.prefix.length);
    }
    this.record.goTo(last.prefix);
    this.followRecord();
    this.play(last.alt, last.usi);
  }

  // ---- 編集 -------------------------------------------------------------

  /** 表示ノードの枝 (親局面と手)。ルートなら null */
  edgeOf(node: number): { parent: number; usi: string; index: number } | null {
    const p = this.view.parent[node];
    if (p < 0) return null;
    const parent = this.view.state[p];
    return { parent, usi: this.book.usiOf(parent, this.view.moveIndex[node]), index: this.view.moveIndex[node] };
  }

  /** 選択中のツリーノードの枝 */
  selectedEdge(): { parent: number; usi: string; index: number } | null {
    return this.edgeOf(this.cursor.node);
  }

  /** 手を消す (選択は変えない。選択がその手の先にあれば、手前に戻る)。 */
  async deleteNode(node: number, confirmFn: (msg: string, ok?: string) => Promise<boolean>): Promise<void> {
    const e = this.edgeOf(node);
    if (!e) return;
    // ツリーに出ている手の元は、ルートから辿れる (手の先だけを調べて済ませられる)
    const lost = this.book.unreachableIfRemoved(e.parent, e.index, { sourceReachable: true });
    if (lost > 1 && !(await confirmFn(`この手を消すと、続きを含めて ${lost} 局面が辿れなくなります。消しますか？`, "消す"))) return;
    this.run(new DeleteMove(e.parent, e.usi));
  }

  deleteSelected(confirmFn: (msg: string, ok?: string) => Promise<boolean>): Promise<void> {
    // 定跡に無い局面にいる間は何も選んでいない (外れる前の手を消さない)
    if (this.outsideBook) return Promise.resolve();
    return this.deleteNode(this.cursor.node, confirmFn);
  }

  /** 候補の並びを変える (選択は変えない)。動かしたノードは同じ画面位置に保つ。 */
  reorderNode(node: number, to: "up" | "down" | "first"): void {
    const e = this.edgeOf(node);
    if (!e) return;
    const n = this.book.moveCount(e.parent);
    const target = to === "first" ? 0 : to === "up" ? Math.max(0, e.index - 1) : Math.min(n - 1, e.index + 1);
    this.reorderNodeTo(node, target);
  }

  /**
   * 候補の並びの index 番目へ動かす (ツリーのドラッグ・メニュー・Alt+↑↓)。動かしたノードは同じ画面位置に保つ
   * (dropY があれば、ドラッグで置いた画面の高さに)。
   */
  reorderNodeTo(node: number, index: number, dropY?: number): void {
    const e = this.edgeOf(node);
    if (!e || index === e.index) return;
    const moves = nodeMoves(this.book, this.view, node);
    const col = this.layout.col[node];
    const row = this.layout.row[node];
    if (!this.run(new ReorderMove(e.parent, e.usi, index))) return;
    const moved = this.nodeOfMoves(moves);
    if (moved >= 0 && col >= 0 && this.layout.col[moved] >= 0) this.follow = { kind: "keep", node: moved, col, row, y: dropY };
  }

  /** ルートからの手順で辿った表示ノード (無ければ -1) */
  private nodeOfMoves(moves: readonly string[]): number {
    const view = this.view;
    let n = 0;
    for (const usi of moves) {
      let c = this.links.firstChild[n];
      while (c >= 0 && this.book.usiOf(view.state[n], view.moveIndex[c]) !== usi) c = this.links.nextSibling[c];
      if (c < 0) return -1;
      n = c;
    }
    return n;
  }

  reorderSelected(to: "up" | "down" | "first"): void {
    if (this.outsideBook) return;
    this.reorderNode(this.cursor.node, to);
  }

  /** ノードまでの手を、それぞれの局面の第 1 候補にする。 */
  makeLineFirst(node = this.cursor.node): void {
    const cmds: Command[] = [];
    let n = node;
    while (this.view.parent[n] >= 0) {
      const p = this.view.parent[n];
      if (this.view.moveIndex[n] !== 0) {
        cmds.push(new ReorderMove(this.view.state[p], this.book.usiOf(this.view.state[p], this.view.moveIndex[n]), 0));
      }
      n = p;
    }
    if (cmds.length) this.run(new Batch("ここまでの手を第 1 候補にする", cmds));
  }

  setMoveProps(props: { weight?: number; mark?: number }, node = this.cursor.node): void {
    const e = this.edgeOf(node);
    if (e) this.run(new SetMoveProps(e.parent, e.usi, props));
  }

  /** W: 選んでいる手の重みを 0 と 1 で切り替える (2 以上の重みは変えない) */
  toggleWeight01(): void {
    const e = this.outsideBook ? null : this.selectedEdge();
    if (!e) return;
    const w = this.book.move(e.parent, e.index).weight;
    if (w > 1) {
      notify(`重み ${w} の手は W で切り替えません (0 か 1 のときだけ)`);
      return;
    }
    this.setMoveProps({ weight: w === 0 ? 1 : 0 });
  }

  /** E: 選んでいるノードの折りたたみを切り替える (子のある本体だけ) */
  toggleCollapseSelected(): void {
    const node = this.cursor.node;
    if (this.outsideBook || node < 0) return;
    if (this.view.kind[node] !== NODE_BODY || this.cursor.treeLinks.firstChild[node] < 0) return;
    this.toggleCollapse(this.view.state[node]);
  }

  setComment(text: string): void {
    const s = this.state;
    if (s < 0) return;
    if ((this.book.comment(s) ?? "") === text) return;
    this.run(new SetComment(s, text || null));
  }

  /** 合流スタブを本体にする。選択はその新しい本体へ。 */
  makeBody(node: number): void {
    if (this.view.kind[node] !== NODE_MERGE) return;
    const state = this.view.state[node];
    const parent = parentStateOfNode(this.view, node);
    const moves = nodeMoves(this.book, this.view, node);
    const at = { col: this.layout.col[node], row: this.layout.row[node] };
    if (!this.run(new SetBodies([[state, parent]], "ここを本体にする"))) return;
    this.record.goTo(moves);
    this.followRecord(true);
    this.follow = { kind: "anchor", ...at };
    this.revealSelection();
    ui.revision++;
  }

  setRule(rule: BodyRule): void {
    if (rule === this.rule) return;
    this.run(new SetRule(rule));
  }

  /** 方針どおりに本体を並べ直す (警告を一括で解消する)。何局面動いたかを返し、表示もする。 */
  relayoutBodies(): number {
    // いま見ている開始局面のツリーだけで決める
    const want = computeBodies(this.book, [this.root], this.rule);
    const actual = viewBodies(this.book, this.view);
    const changes: Array<[number, number]> = [];
    for (let s = 0; s < want.length; s++) {
      if (want[s] >= 0 && actual[s] >= 0 && want[s] !== actual[s]) changes.push([s, want[s]]);
    }
    if (!changes.length) {
      this.relayoutResult = { moved: 0, remaining: this.warnings.length };
      notify("方針と違う本体はありません");
      ui.revision++;
      return 0;
    }
    this.run(new SetBodies(changes, `方針どおりに並べ直す (${changes.length} 局面)`));
    this.relayoutResult = { moved: changes.length, remaining: this.warnings.length };
    notify(`${changes.length} 局面の本体を移しました (元に戻す: Ctrl/⌘+Z)`);
    ui.revision++;
    return changes.length;
  }

  toggleCollapse(state: number): void {
    if (this.collapsed.has(state)) this.collapsed.delete(state);
    else {
      this.collapsed.add(state);
      this.selectCollapsedAncestor(state);
    }
    this.relayout();
    this.follow = { kind: "nearest" };
  }

  /**
   * 選択が畳んだ枝の中にあれば、畳んだ局面まで戻す (選択を見えない所に置かない)。
   * 実際に辿った手順のうち、その局面に着いた所までに戻すので、棋譜 (履歴) の先は残る。
   */
  private selectCollapsedAncestor(state: number): void {
    const body = this.view.bodyNode[state];
    if (body < 0) return;
    let inside = false;
    for (let n = this.view.parent[this.cursor.node]; n >= 0; n = this.view.parent[n]) {
      if (n === body) {
        inside = true;
        break;
      }
    }
    if (!inside) return;
    const k = this.cursor.states.indexOf(state);
    if (k < 0) return;
    const r = this.rejoin;
    if (r && k < r.path.length) this.record.goTo(this.cursor.path.slice(0, k));
    else this.record.seek(r ? r.moves.length + k - r.path.length : k);
    this.followRecord();
    this.lastBoardMove = null;
  }

  expandAll(): void {
    if (!this.collapsed.size) return;
    const chain = this.anchorChain();
    this.collapsed.clear();
    this.relayout();
    this.anchorTo(chain);
  }

  /** ノードより下の折りたたみをすべて開く。 */
  /**
   * このノードと、ツリーでその下に出ているノード (畳んだ所も) の局面のうち、評価値のあるもの。
   * 合流スタブはその局面まで (続きは本体の所にあるので辿らない)。
   */
  evalStatesBelow(node: number): number[] {
    const out: number[] = [];
    const seen = new Uint8Array(this.book.stateCount);
    const stack = [node];
    while (stack.length) {
      const n = stack.pop()!;
      const st = this.view.state[n];
      if (st >= 0 && !seen[st]) {
        seen[st] = 1;
        if (this.book.evalsRaw(st).length) out.push(st);
      }
      for (let c = this.links.firstChild[n]; c >= 0; c = this.links.nextSibling[c]) stack.push(c);
    }
    return out;
  }

  /** このノード以下の評価値を消す (Undo 1 回で戻る)。消した局面の数を返す */
  clearEvalsBelow(node: number): number {
    const states = this.evalStatesBelow(node);
    if (!states.length) {
      notify("このノード以下に評価値はありません");
      return 0;
    }
    if (!this.run(new ClearEvals(this.view.state[node], states))) return 0;
    notify(`${states.length} 局面の評価値を消しました (元に戻すで戻る)`);
    return states.length;
  }

  expandBelow(node: number): void {
    const stack = [node];
    while (stack.length) {
      const n = stack.pop()!;
      this.collapsed.delete(this.view.state[n]);
      for (let c = this.links.firstChild[n]; c >= 0; c = this.links.nextSibling[c]) stack.push(c);
    }
    this.relayout();
    this.follow = { kind: "nearest" };
  }

  computeEdgePawn(): EdgePawnConflict[] {
    if (!this.edgePawn) this.edgePawn = findEdgePawnConflicts(this.book);
    return this.edgePawn;
  }

  /** 定跡の局面へ (警告の一覧などから)。本体のノードを選ぶ。 */
  goToState(state: number): void {
    const node = this.view.bodyNode[state];
    if (node < 0) return;
    this.cursor.select(node);
    this.syncRecord();
    this.moved({ kind: "center" });
  }

  /** 表示ノードへ (警告の一覧から合流スタブへ)。本体へは移らない。 */
  goToNode(node: number): void {
    this.cursor.selectPinned(node);
    this.syncRecord();
    this.moved({ kind: "center" });
  }

  // ---- 棋譜 -------------------------------------------------------------

  copyText(kind: CopyKind, moves: readonly string[] = this.moves, from = 0): string {
    const path = this.pathOf(moves);
    switch (kind) {
      case "usi":
        return pathToUsi(path, from);
      case "kif":
        return pathToKIF(path, from);
      case "ki2":
        return pathToKI2(path, from);
      case "csa":
        return pathToCSA(path, from);
      case "sfen":
        return `sfen ${pathToSfen(path)}`;
      case "ja":
        return pathToJapaneseMoves(path, from);
    }
  }

  /**
   * 貼り付けた棋譜を棋譜 (履歴) にする。定跡は変えない (足すのは reflectRecord)。
   * allBranches なら、分岐は定跡に反映するときに一緒に足すので覚えておく。
   * 開始局面が途中の局面なら、そこまでの手順につなぐ。ツリーに無い開始局面は履歴に持てないので、
   * 確かめてから開始局面ごと定跡に足す。
   */
  async loadRecord(
    text: string,
    allBranches: boolean,
    confirmFn: (msg: string, ok?: string) => Promise<boolean>,
    opts: { quiet?: boolean } = {},
  ): Promise<void> {
    const t = text.trim();
    // 局面だけ (SFEN) なら棋譜にはせず、ツリーのその局面を選ぶ
    const sfen = bareSfen(t);
    if (sfen) {
      if (!this.showPosition(sfen)) notify("局面がツリーにありません", "error");
      return;
    }
    // quiet (Ctrl/⌘+V): 読めなくても何も出さない
    const fail = (message: string) => {
      if (!opts.quiet) notify(message, "error");
    };
    let record: Record | Error;
    // KIF・KI2 の「入玉勝ち」は勝ち。CSA・JKF の入玉宣言は宣言した記録だけ (gameEnd.ts)
    let kachiWins = false;
    if (/^(position|sfen|startpos)/.test(t)) record = Record.newByUSI(t);
    else {
      const format = detectRecordFormat(t);
      kachiWins = format === RecordFormatType.KIF || format === RecordFormatType.KI2;
      record =
        format === RecordFormatType.CSA
          ? importCSA(t)
          : format === RecordFormatType.KI2
            ? importKI2(t)
            : format === RecordFormatType.JKF
              ? importJKFString(t)
              : importKIF(t);
    }
    if (record instanceof Error) {
      fail(`棋譜を読めませんでした: ${record.message}`);
      return;
    }
    const startSfen = record.initialPosition.sfen;
    // 棋譜の手順 (本譜と分岐)。棋譜欄の変化としてはいつも全部持ち、定跡に足す分岐は allBranches のときだけ
    const everyLine: string[][] = [];
    const walk = (node: typeof record.first, acc: string[]) => {
      for (let b: typeof node | null = node; b; b = b.branch) {
        const mv = b.move;
        const line = "usi" in mv ? [...acc, mv.usi] : acc;
        if (b.next) walk(b.next, line);
        else if (line.length) everyLine.push(line);
      }
    };
    if (record.first.next) walk(record.first.next, []);
    const lines = allBranches ? everyLine : everyLine.slice(0, 1);
    if (!lines.length) {
      fail("棋譜に指し手がありません");
      return;
    }
    let start = this.book.findStateBySfen(startSfen);
    const body = start >= 0 ? this.view.bodyNode[start] : -1;
    if (body < 0) {
      const cmds: Command[] = [];
      if (start < 0) {
        if (!(await confirmFn("棋譜の開始局面が定跡にありません。開始局面として定跡に追加しますか？", "追加する"))) return;
        const addRoot = new AddRoot(startSfen);
        cmds.push(addRoot);
        // ルートは apply で決まるので、先に作って同じ state を使う
        addRoot.apply(this.book);
        start = addRoot.state;
        addRoot.revert(this.book);
      }
      for (const line of lines) cmds.push(new AddLine(start, line));
      this.run(new Batch(`棋譜を追加 (${lines.length} 手順)`, cmds));
      return;
    }
    const prefix = nodeMoves(this.book, this.view, body);
    const [main, ...branches] = lines.map((line) => [...prefix, ...line]);
    const ends = collectEnds(record, prefix, kachiWins);
    this.openRecord(main, main.length, everyLine.slice(1).map((line) => [...prefix, ...line]), collectComments(record, prefix), ends);
    this.pasted = branches.length ? { main, branches } : null;
    notify(everyLine.length > 1 ? `棋譜を読み込みました (分岐 ${everyLine.length - 1})` : "棋譜を読み込みました");
  }

  /**
   * 追従のツールから届いた局面 (開始局面 + 手順の全体) に棋譜を合わせる。
   * - 届いた手順がいまの棋譜の続きなら後ろに足す。
   * - いまの棋譜の続きではないが、最後に受け取った手順 (after) の続きなら (利用者が変化を指して外れたあと「最新へ戻る」):
   *   棋譜の木は残し、届いた手順を本譜として伸ばす。自分で指した手順は変化として残る。
   * - どちらの続きでもなければ (新しい対局・待った)、棋譜ごと置き換える。
   * - 棋譜の最後の局面にいたときだけ、届いた局面へ動く (toEnd なら必ず)。途中を見ていたら位置は動かさない
   *   (置き換えで、見ていた局面が新しい手順に無くなったときは最後へ)。
   * - addToTree なら盤で指したのと同じく、定跡の局面から先の新しい手を定跡に足す (Undo 1 回分)。
   *   新しい手の手前で棋譜が定跡から外れていたら足さない。
   * - comments (CSA で届いたとき。届いた開始局面からの手順が鍵) があれば、棋譜のコメントをそれに替える
   *   (届くのはいつも対局の全体。指し手より後からコメントだけ届くこともある)。無ければ棋譜のコメントは触らない。
   *   そのとき終局 (end) も、届いたものに替える (終わっていなければ消す)。
   * 開始局面がツリーに無ければ何もせず false (棋譜はツリーの開始局面からの手順しか持てない)。
   */
  receiveLine(
    startSfen: string,
    moves: readonly string[],
    opts: { addToTree: boolean; toEnd?: boolean; after?: readonly string[] | null; comments?: ReadonlyMap<string, string>; end?: GameEnd | null },
  ): boolean {
    const start = this.book.findStateBySfen(startSfen);
    const body = start >= 0 ? (this.view.bodyNode[start] ?? -1) : -1;
    if (body < 0) return false;
    const prefix = nodeMoves(this.book, this.view, body);
    const full = [...prefix, ...moves];
    if (opts.comments) {
      const head = prefix.join(" ");
      this.recordComments = new Map([...opts.comments].map(([key, text]) => [head && key ? `${head} ${key}` : head || key, text]));
      // 終局もコメントと同じ扱い: 届いた棋譜のものに替える (まだ終わっていなければ消える)
      this.recordEnds = opts.end ? new Map([[full.join(" "), opts.end]]) : new Map();
    }
    const old = this.record.moves;
    let common = 0;
    while (common < old.length && common < full.length && old[common] === full[common]) common++;
    const atEnd = this.record.ply === old.length;
    const before = this.record.ply;
    if (opts.addToTree) {
      let state = this.root;
      let i = 0;
      for (; i < full.length; i++) {
        const k = this.book.findMove(state, full[i]);
        if (k < 0) break;
        state = this.book.nextOf(state, k);
      }
      // i < common: 前から棋譜にあった手で定跡から外れている (定跡に無い局面から先は足さない)
      if (i < full.length && i >= common) this.run(new AddLine(state, full.slice(i)));
    }
    const same = common === old.length && common === full.length;
    if (!same) {
      const after = opts.after;
      if (common === old.length) {
        // いまの棋譜の続き: 後ろに足す
        this.record.moves = full;
      } else if (after && after.length <= full.length && after.every((usi, i) => full[i] === usi)) {
        // 最後に受け取った手順の続き (利用者が外れていただけ): 木は残し、届いた手順を本譜として伸ばす
        this.record.moves = full;
        this.record.promote();
      } else {
        // 置き換わった (新しい対局・待った): 届いた手順が新しい本譜
        this.record.reset([full], this.record.ply);
      }
      this.pasted = null;
    }
    // 続き: 最後にいたら最後へ。置き換え: 見ていた局面が残っていればそのまま、無ければ最後へ
    const stay = !opts.toEnd && !atEnd && before <= common;
    this.record.ply = stay ? before : full.length;
    if (this.record.ply !== before || (!same && !stay)) {
      this.followRecord();
      this.moved(this.cursor.arrival >= 0 ? { kind: "jump" } : { kind: "nearest" });
    } else {
      ui.revision++;
    }
    return true;
  }

  /**
   * 局面 (SFEN) がツリーにあれば選び、棋譜をルートからその局面までの手順 (本体の手順) にする。無ければ false。
   * 局面は定跡にあっても、いまの開始局面から辿れなければ「ツリーに無い」。
   */
  showPosition(sfen: string): boolean {
    const state = this.book.findStateBySfen(sfen);
    const body = state >= 0 ? this.view.bodyNode[state] : -1;
    if (body < 0) return false;
    const moves = nodeMoves(this.book, this.view, body);
    // 局面へ移るだけ (棋譜の読み込みではないので、本譜は替えない)
    this.pasted = null;
    this.goToMoves(moves);
    return true;
  }

  /** 棋譜の ply 手目の局面 (0 = 開始局面) に、読み込んだ棋譜のコメントがあれば返す (無ければ "")。 */
  recordCommentAt(ply: number): string {
    if (ply < 0 || ply > this.record.moves.length) return "";
    return this.recordCommentOf(this.record.moves.slice(0, ply));
  }

  /** 開始局面からその手順の局面に、読み込んだ棋譜のコメントがあれば返す (本譜・変化のどこでも。無ければ "") */
  recordCommentOf(path: readonly string[]): string {
    if (!this.recordComments.size) return "";
    return this.recordComments.get(path.join(" ")) ?? "";
  }

  /** 開始局面からその手順で終局していれば、その終局 (本譜・変化のどこでも。無ければ null) */
  recordEndOf(path: readonly string[]): GameEnd | null {
    if (!this.recordEnds.size) return null;
    return this.recordEnds.get(path.join(" ")) ?? null;
  }

  /** 棋譜のいまの局面のコメント (読み込んだ棋譜のもの。無ければ "") */
  get recordComment(): string {
    return this.recordCommentAt(this.record.ply);
  }

  /** 棋譜のいまの位置までのうち、定跡に足す手順 (貼り付けた分岐のうち、いまの位置より手前で分かれたものも)。 */
  private recordLines(): string[][] {
    const lines = [this.record.current];
    const p = this.pasted;
    if (!p) return lines;
    for (const branch of p.branches) {
      let at = 0;
      while (at < branch.length && branch[at] === p.main[at]) at++;
      if (at < this.record.ply && this.record.isPrefix(p.main.slice(0, at + 1))) lines.push(branch);
    }
    return lines;
  }

  private inBook(line: readonly string[]): boolean {
    let state = this.root;
    for (const usi of line) {
      const i = this.book.findMove(state, usi);
      if (i < 0) return false;
      state = this.book.nextOf(state, i);
      if (state < 0) return false;
    }
    return true;
  }

  /** 定跡に反映できる手があるか (棋譜のいまの位置までに、定跡に無い手があるか)。 */
  get canReflect(): boolean {
    return this.recordLines().some((line) => !this.inBook(line));
  }

  /** 棋譜のいまの位置までを定跡に足す。 */
  reflectRecord(): void {
    const lines = this.recordLines().filter((line) => !this.inBook(line));
    if (!lines.length) return;
    if (!this.run(new ReflectRecord(`定跡に反映 (${lines.length} 手順)`, lines.map((line) => new AddLine(this.root, line))))) return;
    this.followRecord();
    this.moved({ kind: "center" });
  }

  /** いまの局面に手をまとめて足す (Undo 1 回分)。選択は変えない。 */
  addMoves(state: number, usis: readonly string[], label: string): void {
    if (!usis.length) return;
    if (this.collapsed.delete(state)) this.relayout();
    this.run(new Batch(label, usis.map((usi) => new AddMove(state, usi))));
  }

  /** いまの棋譜の写しを、いまの開始局面の棋譜として置く (この開始局面を離れるとき) */
  private keepRecord(): void {
    this.kept = { record: this.record.clone(), pasted: this.pasted, comments: this.recordComments, ends: this.recordEnds };
    keptRecords.set(startKey(this.rootSfen), this.kept);
  }

  /** いまの開始局面の棋譜を持ってくる (最後に置いた・持ってきた物のままなら何もしない)。置いてあるものが無ければ false */
  private takeRecord(): boolean {
    const k = keptRecords.get(startKey(this.rootSfen));
    if (!k) return false;
    if (k !== this.kept) {
      this.record.copyFrom(k.record);
      this.pasted = k.pasted;
      this.recordComments = k.comments;
      this.recordEnds = k.ends;
      this.kept = k;
    }
    return true;
  }

  /**
   * タブを移ってきたとき (from = 前のタブ): 棋譜は定跡に属さず、開始局面ごとに 1 つ。
   * 前のタブの棋譜をその開始局面の棋譜として置き、この開始局面の棋譜を持ってくる (どのタブで最後に触っていても続く。
   * まだ無ければこのタブのまま)。この定跡に無い手があれば、ツリーの選択は辿れる所まで (いまの局面が定跡にあればそこ)。
   * 開始局面が違うタブから来たときは、前のタブの局面と同じ局面があればその局面を選ぶ。
   */
  takeRecordFrom(from: Session): void {
    from.keepRecord();
    const mine = this.kept;
    if (this.takeRecord() && this.kept !== mine) {
      const before = this.cursor.node;
      this.followRecord();
      this.moved(this.cursor.node === before ? null : { kind: "nearest" });
    }
    if (startKey(from.rootSfen) === startKey(this.rootSfen)) return;
    if (startKey(from.sfen()) === startKey(this.sfen())) return;
    const state = this.book.findStateBySfen(from.sfen());
    if (state >= 0 && this.view.bodyNode[state] >= 0) this.goToState(state);
  }

  /** 棋譜の各手が定跡に無いか (手の前の局面から定跡に枝が無ければ true)。途中で外れて合流した後の手は定跡にある手。 */
  offBookMoves(moves: readonly string[] = this.record.moves): boolean[] {
    const out: boolean[] = [];
    const board = Board.fromSfen(this.rootSfen);
    let state = this.root;
    for (const usi of moves) {
      const i = state >= 0 ? this.book.findMove(state, usi) : -1;
      out.push(i < 0);
      board.applyUsi(usi);
      state = i >= 0 ? this.book.nextOf(state, i) : this.book.findState(board);
    }
    return out;
  }

  /** 解析結果を書き足したあとの描き直し。 */
  evalsChanged(): void {
    this.evalRevision++;
    ui.revision++;
  }

  // ---- 保存 -------------------------------------------------------------

  toSbkBytes(): Uint8Array {
    const { file } = bookToSbk(this.book);
    return encodeSbk(file);
  }

  /** 保存する中身を作る時点の印 (書き終わるまでの間の編集を、保存済みにしないため) */
  saveMark(): SaveMark {
    return this.history.saveMark();
  }

  /** mark (保存する中身を作った時点) を保存済みにする。そのあとの編集は未保存のまま */
  markSaved(mark?: SaveMark): void {
    this.history.markSaved(mark);
    this.unsavedNew = false;
    ui.revision++;
  }

  get modified(): boolean {
    return this.unsavedNew || this.history.modified;
  }
}

/** 編集の前に集めておく、増分の更新に要る情報 (Session.prepare) */
interface Prepared {
  codes?: Array<[number, number]>;
  stateCount: number;
  comment?: number;
  /** 消す手の表示ノードと、その手の番号 */
  removed?: { node: number; index: number };
}

/** 手を消して増分で外した表示 (Session.removeIncremental)。取り消しで同じものを戻す */
interface RemovedView {
  /** 外した直後の shapeRevision (これと同じ形のときだけ戻せる) */
  revision: number;
  child: number;
  parent: number;
  /** 消した手の番号 */
  index: number;
  /** 外す前の兄弟 */
  prev: number;
  next: number;
  /** 外したノードと、その元の種類 */
  nodes: number[];
  kinds: Uint8Array;
  /** 外す前の警告と、外したノードの局面の同一局面グループ */
  warnings: BodyWarning[] | null;
  groups: Map<number, number[] | undefined>;
}

/**
 * 読み込んだ棋譜 (tsshogi) のコメントを、開始局面からの手順ごとに集める (分岐も)。prefix はツリーの開始局面から棋譜の開始局面までの手順。
 * 投了などの特別な手のコメントは、その手の前の局面に足す (盤に局面が無いため)。
 */
export function collectComments(record: Record, prefix: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const put = (moves: readonly string[], text: string) => {
    const t = text.trim();
    if (!t) return;
    const key = moves.join(" ");
    const old = out.get(key);
    out.set(key, old ? `${old}\n${t}` : t);
  };
  put(prefix, record.first.comment);
  const walk = (node: typeof record.first | null, acc: string[]) => {
    for (let b = node; b; b = b.branch) {
      const mv = b.move;
      const line = "usi" in mv ? [...acc, mv.usi] : acc;
      put(line, b.comment);
      if ("usi" in mv && b.next) walk(b.next, line);
    }
  };
  walk(record.first.next, [...prefix]);
  return out;
}

/** 新しい空の定跡 (起動したときと「新規」) */
/** 空の定跡 (開始局面だけ)。rootSfen を渡すと、その局面を開始局面にする (渡さなければ平手) */
export function newSession(rootSfen?: string): Session {
  return new Session(rootSfen ? Book.create(rootSfen) : Book.create(), "新しい定跡.sbk");
}

export const session = shallowRef<Session>(newSession());
