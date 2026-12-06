// 前例と閲覧定跡の状態 (盤・ツリー・前例パネルで共有する)。
//
// どちらも非同期に届くので、ShogiHome の定跡パネル・前例タブに入れた対策と同じ考え方で扱う:
// 届いた結果は「どの局面のものか」を持ち、いまの局面のものでなければ出さない (古い局面の手を
// いまの局面で組み直さない)。取り直しの間は前の表示を残して 1 回で入れ替え、その間は操作だけ止める。
// 表の透明度は変えない (ちらつくため)。待たされたときは見出しに「取得中…」と出す。

import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import type { Book } from "../core/book/book";
import type { ReferenceBook, ScoreView } from "../core/formats/referenceBook";
import { decodeEval } from "../core/sbk/codec";
import { type DbSlot, desktopDefaultFolder, desktopPickFolder, desktopSlots, isDesktop } from "../platform/desktop";
import { LocalPrecedentSource } from "../platform/kc2";
import type { CandidateOrder, CandidateRow } from "./referenceRows";
import {
  ApiPrecedentSource,
  type CandidateStats,
  FlippedPrecedentSource,
  type PrecedentOrder,
  type PrecedentPage,
  type PrecedentSource,
} from "../platform/precedents";
import { askConfirm } from "./confirm";

const apiSource = new ApiPrecedentSource();

/** 「引かない」: 何も取りに行かず、空の結果をすぐ返す (外へは何も送らない)。 */
class OffPrecedentSource implements PrecedentSource {
  readonly name = "引かない";
  peekCandidates(sfen: string): CandidateStats {
    return { sfen, total: 0, candidates: [] };
  }
  candidates(sfen: string): Promise<CandidateStats> {
    return Promise.resolve(this.peekCandidates(sfen));
  }
  peekPrecedents(sfen: string, order: PrecedentOrder, q: string): PrecedentPage {
    return { sfen, order, q, games: [], next: null };
  }
  precedents(sfen: string, order: PrecedentOrder, q: string): Promise<PrecedentPage> {
    return Promise.resolve(this.peekPrecedents(sfen, order, q));
  }
  game(): Promise<never> {
    return Promise.reject(new Error("前例を引かない設定です"));
  }
}
const offSource = new OffPrecedentSource();

/**
 * 478shogi API を使うことへの了承 (この端末に覚える)。API を使うと、局面が変わるたびにいまの局面の SFEN が外へ送られるので、
 * 最初は「引かない」にしておき、API を選んだときに何が送られるかを示して了承を取る。
 */
const CONSENT_KEY = "kiricanvas.apiConsent";
export const apiConsent = ref(load(CONSENT_KEY) === "granted");
const API_CONSENT_TEXT = `前例 (実戦例) を 478shogi API から引きます。

局面が変わるたびに、いまの局面 (SFEN: 盤面・持ち駒・手番) が api.478shogi.com に送られます。前例を対局者で絞り込んだときは、その条件 (入力した名前) も送られます。定跡の中身・ファイル名・利用者を特定する情報は送りません。

478shogi API の提供は、予告なく終了することがあります。

局面を外へ送りたくなければ「引かない」のままにしてください (デスクトップ版は手元の KiriCompass DB からも引けます)。この選択はこの端末に覚え、前例の見出しの取り先でいつでも変えられます。`;

/** 前例の取り先 (478shogi API、引かない、デスクトップ版ならローカルの KiriCompass DB) */
export const baseSource = shallowRef<PrecedentSource>(offSource);
/**
 * 前例の対局者名の絞り込み (nameQuery.ts の検索式。"" = 絞り込まない)。局面が変わっても、定跡のタブを替えても保つ
 * (相手を追いかけて研究する使い方)。この端末には覚えない。候補手の表は絞り込まない。
 */
export const precedentQuery = ref("");
/** 先後反転した局面の前例を見ているか (「反転を探す」を押したときだけ。局面が変わったら戻す) */
export const flipPrecedents = ref(false);
const flippedSources = new WeakMap<PrecedentSource, FlippedPrecedentSource>();
/** いま引く取り先 (反転を見ているなら、反転して引いて元の向きに直す口) */
export const precedentSource = computed<PrecedentSource>(() => {
  const base = baseSource.value;
  if (!flipPrecedents.value) return base;
  let f = flippedSources.get(base);
  if (!f) flippedSources.set(base, (f = new FlippedPrecedentSource(base)));
  return f;
});

// ---- 前例の取り先の切り替え (Public / Private / .sfen のスロット) ---------------------------

export type SourceChoice = "api" | "off" | DbSlot["slot"];
export const SLOT_LABEL: Record<DbSlot["slot"], string> = { public: "Public", private: "Private", sfen: ".sfen" };

/** KC2 の data フォルダ (デスクトップ版だけ。この端末に覚える) */
export const dbFolder = ref<string | null>(load("kiricanvas.kc2Folder"));
export const dbSlots = shallowRef<DbSlot[]>([]);
export const sourceChoice = ref<SourceChoice>((load("kiricanvas.precedentSource") as SourceChoice | null) ?? "off");
/** 前例を引いていない (取り先が「引かない」) */
export const precedentsOff = computed(() => sourceChoice.value === "off");

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // 覚えられなくても動く
  }
}

const locals = new Map<string, LocalPrecedentSource>();

/** 取り先を切り替える。DB が無ければ API (了承済みのとき) か「引かない」に戻す。API の了承を取るのは enableApi。 */
export function chooseSource(choice: SourceChoice): void {
  const slot = choice === "api" || choice === "off" ? undefined : dbSlots.value.find((s) => s.slot === choice && s.exists);
  if (!slot) {
    const api = choice !== "off" && apiConsent.value;
    sourceChoice.value = api ? "api" : "off";
    baseSource.value = api ? apiSource : offSource;
  } else {
    let src = locals.get(slot.path);
    if (!src) locals.set(slot.path, (src = new LocalPrecedentSource(SLOT_LABEL[slot.slot], slot.path)));
    sourceChoice.value = choice;
    baseSource.value = src;
  }
  save("kiricanvas.precedentSource", sourceChoice.value);
}

/** 478shogi API を使う。まだ了承していなければ、何が送られるかを示して聞く。使うことになったら true。 */
export async function enableApi(): Promise<boolean> {
  if (!apiConsent.value) {
    if (!(await askConfirm(API_CONSENT_TEXT, "478shogi API を使う"))) return false;
    apiConsent.value = true;
    save(CONSENT_KEY, "granted");
  }
  chooseSource("api");
  return true;
}

/** data フォルダの中の DB を調べ直し、覚えている取り先を選び直す。 */
export async function refreshSlots(): Promise<void> {
  if (isDesktop() && !dbFolder.value) {
    // 画面で選んだことが無ければ、環境変数の data フォルダ (あれば Public から)
    dbFolder.value = await desktopDefaultFolder();
    if (dbFolder.value && !load("kiricanvas.precedentSource")) sourceChoice.value = "public";
  }
  if (!isDesktop() || !dbFolder.value) {
    dbSlots.value = [];
    chooseSource(sourceChoice.value);
    return;
  }
  dbSlots.value = await desktopSlots(dbFolder.value);
  chooseSource(sourceChoice.value);
}

/** data フォルダを選ぶ。選んだら Public があればそれにする。 */
export async function pickDbFolder(): Promise<void> {
  const folder = await desktopPickFolder();
  if (!folder) return;
  dbFolder.value = folder;
  save("kiricanvas.kc2Folder", folder);
  dbSlots.value = await desktopSlots(folder);
  chooseSource(dbSlots.value.find((s) => s.exists)?.slot ?? sourceChoice.value);
}

if (isDesktop()) void refreshSlots().catch(() => chooseSource(sourceChoice.value));
else chooseSource(sourceChoice.value);

const sourceIds = new WeakMap<PrecedentSource, number>();
let nextSourceId = 1;
/** 取得の鍵に取り先を入れる (取り先を替えたら別の鍵になり、取り直す) */
export function withSource(rest: string): string {
  const src = precedentSource.value;
  let id = sourceIds.get(src);
  if (!id) sourceIds.set(src, (id = nextSourceId++));
  return `${id}\n${rest}`;
}
/** withSource で作った鍵の局面 (最後の部分) */
export const keySfen = (key: string): string => key.slice(key.lastIndexOf("\n") + 1);
/** 候補手の表の並べ方 (盤の矢印もこれに合わせる) */
export const candidateOrder = ref<CandidateOrder>("count");
/** 盤に出す矢印: どの局面の、どの手か (優先する順) */
export const arrowTargets = shallowRef<{ sfen: string; usis: string[] }>({ sfen: "", usis: [] });
/** 候補手の表に出している行 (いまの局面の表になっているときだけ。数字キーが使う) */
export const shownCandidates = shallowRef<{ sfen: string; order: CandidateOrder; rows: readonly CandidateRow[] } | null>(null);
/** 閲覧定跡 (開いていなければ null) */
export const referenceBook = shallowRef<ReferenceBook | null>(null);
/** 閲覧定跡の照会が終わるたびに増える (表示の描き直し用) */
export const referenceTick = ref(0);
/** 閲覧定跡のファイルが書き換えられて読み直すたびに増える (引き直し用) */
export const referenceRevision = ref(0);

/** 閲覧定跡を替える。ファイルが書き換えられたら、表とツリーが引き直す。 */
export function setReferenceBook(book: ReferenceBook | null): void {
  if (referenceBook.value) referenceBook.value.onChanged = undefined;
  if (book) {
    book.onChanged = () => {
      if (referenceBook.value !== book) return;
      referenceRevision.value++;
      referenceTick.value++;
    };
  }
  referenceBook.value = book;
  referenceTick.value++;
}

/** 取得が待たされたと見なすまでの時間 (速く返るときは「取得中…」を一度も出さない) */
export const STALE_DELAY_MS = 300;

/**
 * 局面を続けて動かしている間は、大きな表の入れ替えを待つ (useSettledSwap)。
 * 取得済みの前例が 100 行ある局面を通るたびに表を丸ごと描き直すと、それだけで 1 手あたりの時間が倍になり、
 * ← → を押しっぱなしにしたときに盤・ツリーがかくつく。
 */
export const SWAP_QUIET_MS = 120;
export const SWAP_SETTLE_MS = 80;

/**
 * 表がいまの局面のものでない間、見出しに出す文字。
 * - まだ取っていない局面 (取りに行っている): 「取得中…」
 * - 取得済みで、続けて動かしている間の入れ替えを待っているだけ (useSettledSwap): 「移動中…」。
 *   取りに行っていないのに「取得中…」とは出さない。何も出さないと、表が前の局面のままなのが分からない
 */
export function waitingLabel(cached: boolean): string {
  return cached ? "移動中…" : "取得中…";
}

/**
 * 表に出すものの入れ替えを、動きが落ち着くまで待つ。swap() を呼ぶと:
 * - 前の入れ替えから SWAP_QUIET_MS 以上たっていれば、すぐ入れ替える (1 手ずつ動かすときは待たない)
 * - 続けて動かしている間は入れ替えず、SWAP_SETTLE_MS 動きが無くなったら最後のものに入れ替える
 * apply は入れ替える中身 (呼ばれた時点のいまの値を自分で読む)。now() は、届いた応答など待たせないもの用
 */
export function useSettledSwap(apply: () => void): { swap: () => void; now: () => void } {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = () => {
    clearTimeout(timer);
    timer = undefined;
    last = performance.now();
    apply();
  };
  const swap = () => {
    clearTimeout(timer);
    timer = undefined;
    const t = performance.now();
    if (t - last >= SWAP_QUIET_MS) return now();
    // 続けて動いている: 落ち着いてから。動いた時刻は覚える (押しっぱなしの間、ずっと「続けて動いている」になる)
    last = t;
    timer = setTimeout(now, SWAP_SETTLE_MS);
  };
  onScopeDispose(() => clearTimeout(timer));
  return { swap, now };
}

/**
 * 表示する評価値。やねうら王形式 (指す側から見た値) は先手から見た値にする (旧 KiriCompass と同じ。
 * 後手番の局面の手は符号を反転)。.sbk の記録値は先手から見た値なのでそのまま (ShogiGUI も記録のまま出す)。
 */
export function displayScore(view: ScoreView, sfen: string, score: number | null): number | null {
  if (score === null) return null;
  if (view === "mover" && sfen.split(" ")[1] === "w") return score === 0 ? 0 : -score;
  return score;
}

/**
 * 並べ替えに使う値 (指す側から見て大きいほど良い)。やねうら王形式はそのまま。
 * .sbk の記録値は先手から見た値なので、後手番の局面では符号を反転する。
 */
export function moverScore(view: ScoreView, sfen: string, score: number | null): number | null {
  if (score === null) return null;
  if (view === "stored" && sfen.split(" ")[1] === "w") return score === 0 ? 0 : -score;
  return score;
}

/** 定跡の局面に記録された解析 (ツリーのノードと同じく最初の記録)。 */
export function storedEval(book: Book, state: number): { value: number; depth: number } | null {
  const raw = state >= 0 ? book.evalsRaw(state) : [];
  return raw.length ? decodeEval(raw[0]) : null;
}

/**
 * key (局面) が変わるたびに、まだ取っていなければ取る。速く動かしている間 (delay 以内) は取らず、
 * 局面が変わったら前の要求は取り消す。結果は取り先のキャッシュ (has / peek) から読む。
 */
export function useFetchLatest(
  key: () => string | null,
  has: (key: string) => boolean,
  load: (key: string, signal: AbortSignal) => Promise<unknown>,
  delay: () => number,
): { tick: Ref<number>; error: Ref<{ key: string; message: string } | null>; retry: () => void } {
  const tick = ref(0);
  const error = shallowRef<{ key: string; message: string } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ctrl: AbortController | null = null;
  const stop = () => {
    clearTimeout(timer);
    ctrl?.abort();
    ctrl = null;
  };
  const start = (k: string | null) => {
    stop();
    // 別の鍵の失敗を、いまの鍵の失敗として残さない
    if (error.value?.key !== k) error.value = null;
    if (!k || has(k)) return;
    const run = async () => {
      const c = new AbortController();
      ctrl = c;
      try {
        await load(k, c.signal);
        if (error.value?.key === k) error.value = null;
      } catch (e) {
        if (c.signal.aborted) return;
        error.value = { key: k, message: (e as Error).message };
      } finally {
        if (ctrl === c) ctrl = null;
        if (!c.signal.aborted) tick.value++;
      }
    };
    const d = delay();
    if (d > 0) timer = setTimeout(run, d);
    else void run();
  };
  watch(key, (k) => start(k), { immediate: true, flush: "sync" });
  onScopeDispose(stop);
  return {
    tick,
    error,
    retry: () => {
      error.value = null;
      start(key());
    },
  };
}

/**
 * 前例一覧を取りに行く鍵。下段 (前例・候補手の表) を最小化している間は取りに行かない (null)。
 * 取りに行っている途中で最小化したら useFetchLatest がその要求を取り消し、戻したらいまの局面の分を取る
 * (取得済みなら取り直さない)。候補手の集計は盤の矢印が使うので、こちらは通さない。
 */
export function precedentFetchKey(minimized: boolean, key: string): string | null {
  return minimized ? null : key;
}

/** いまの局面の閲覧定跡を引く (候補手の表で使う)。 */
export function useReferenceLookup(key: () => string | null) {
  return useFetchLatest(
    () => {
      const k = key();
      const ref = referenceBook.value;
      return k && ref ? `${referenceBookId(ref)}.${referenceRevision.value}\n${k}` : null;
    },
    (k) => referenceBook.value?.peek(k.split("\n")[1]) !== undefined,
    async (k) => {
      await referenceBook.value?.lookup(k.split("\n")[1]);
      referenceTick.value++;
    },
    () => 0,
  );
}

const bookIds = new WeakMap<ReferenceBook, number>();
let nextBookId = 1;
function referenceBookId(ref: ReferenceBook): number {
  let id = bookIds.get(ref);
  if (!id) bookIds.set(ref, (id = nextBookId++));
  return id;
}

/** delay ミリ秒以上 value が false のままなら true (速く戻るときは一度も true にしない)。 */
export function useDelayedFlag(value: () => boolean, delay = STALE_DELAY_MS): Ref<boolean> {
  const out = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(
    value,
    (v) => {
      clearTimeout(timer);
      if (v) out.value = false;
      else timer = setTimeout(() => (out.value = true), delay);
    },
    { immediate: true },
  );
  onScopeDispose(() => clearTimeout(timer));
  return out;
}
