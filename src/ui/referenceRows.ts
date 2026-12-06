// 候補手・前例の表の行を組む (画面から切り離してテストする)。

import { Position } from "tsshogi";
import type { DisplayedScore } from "../core/engine/score";
import type { ReferenceEntry, ScoreView } from "../core/formats/referenceBook";
import { japaneseMove } from "../core/shogi/notation";
import type { CandidateStats, PrecedentGame } from "../platform/precedents";
import { displayScore, moverScore } from "./references";

/** その局面で定跡 (編集中) に登録されている手 */
export interface BookMoveInfo {
  usi: string;
  weight: number;
  /** 到達局面に記録された解析 */
  stored: { value: number; depth: number } | null;
}

export interface CandidateRow {
  usi: string;
  label: string;
  /** 編集中の定跡にある手 */
  inBook: boolean;
  /** 重み 0 (無効) */
  disabled: boolean;
  /** 閲覧定跡にある手 */
  inReference: boolean;
  /** 表示する評価値 (先手から見た値) */
  score: number | null;
  /** 並べ替えに使う値 (指す側から見て大きいほど良い) */
  sortScore: number | null;
  depth: number | null;
  /** 前例の数 (null = 取れていない) */
  count: number | null;
  /** 選択率 (%)。前例の無い手は null (旧 KiriCompass と同じく 0.0% と書かずに空ける) */
  rate: number | null;
  /** 先手勝率 (%) */
  winRate: number | null;
  /** エンジン検討 (読み筋の最初の手がこの手の行): 先手から見た文字と、指す側から見た数、深さ */
  engine: { text: string; sort: number; depth: number | null } | null;
}

export interface CandidateInput {
  sfen: string;
  bookMoves: BookMoveInfo[];
  /** 前例の集計 (取れていなければ null) */
  stats: CandidateStats | null;
  /** 閲覧定跡 (開いていなければ null)。entry が null なら登録なし、undefined ならまだ引けていない */
  reference: { view: ScoreView; entry: ReferenceEntry | null | undefined } | null;
  /** エンジン検討のいまの結果 (手 → 値)。欄を出していなければ undefined */
  engine?: ReadonlyMap<string, { score: DisplayedScore; depth: number | null }>;
}

export type CandidateOrder = "count" | "score" | "engine";

export function buildCandidateRows(input: CandidateInput): CandidateRow[] {
  const position = Position.newBySFEN(`${input.sfen} 1`);
  if (!position) return [];
  const book = new Map(input.bookMoves.map((m) => [m.usi, m]));
  const stats = new Map((input.stats?.candidates ?? []).map((c) => [c.usi, c]));
  const ref = new Map((input.reference?.entry?.moves ?? []).map((m) => [m.usi, m]));
  const engine = input.engine ?? new Map();
  const usis = [...new Set([...book.keys(), ...ref.keys(), ...stats.keys(), ...engine.keys()])];
  const total = input.stats?.total ?? 0;
  const rows: CandidateRow[] = [];
  for (const usi of usis) {
    const move = position.createMoveByUSI(usi);
    if (!move || !position.isValidMove(move)) continue;
    const b = book.get(usi);
    const st = stats.get(usi);
    const r = ref.get(usi);
    let score: number | null = null;
    let sortScore: number | null = null;
    let depth: number | null = null;
    if (input.reference) {
      // 閲覧定跡を開いている間は、その値だけを出す (編集中の定跡の値と混ぜない)
      if (r) {
        sortScore = moverScore(input.reference.view, input.sfen, r.score);
        score = displayScore(input.reference.view, input.sfen, r.score);
        depth = r.depth;
      }
    } else if (b?.stored) {
      score = b.stored.value;
      sortScore = moverScore("stored", input.sfen, score);
      depth = b.stored.depth || null;
    }
    rows.push({
      usi,
      label: japaneseMove(position, move, undefined, { mark: true }),
      inBook: !!b,
      disabled: b?.weight === 0,
      inReference: !!r,
      score,
      sortScore,
      depth,
      count: input.stats ? (st?.count ?? 0) : null,
      rate: st?.count && total ? (st.count / total) * 100 : null,
      winRate: st?.count ? (st.blackWins / st.count) * 100 : null,
      engine: (() => {
        const e = engine.get(usi);
        return e ? { text: e.score.text, sort: e.score.moverValue, depth: e.depth } : null;
      })(),
    });
  }
  return rows;
}

/**
 * 旧 KiriCompass と同じ並べ方: 閲覧定跡にある手を先に、そのうえで前例数順 (同数なら評価値) か
 * 評価値順 (同値なら前例数)。評価値は指す側から見て良い順。
 * エンジン順はエンジンの値 (指す側から見て良い順。無い手は後ろ) で、同値なら前例数。
 */
export function sortCandidates(rows: CandidateRow[], order: CandidateOrder): CandidateRow[] {
  const s = (r: CandidateRow) => r.sortScore ?? -Infinity;
  const c = (r: CandidateRow) => r.count ?? -1;
  const e = (r: CandidateRow) => r.engine?.sort ?? -Infinity;
  return [...rows].sort((a, b) => {
    if (order === "engine") return e(b) - e(a) || c(b) - c(a) || s(b) - s(a);
    if (a.inReference !== b.inReference) return a.inReference ? -1 : 1;
    if (order === "count") return c(b) - c(a) || s(b) - s(a);
    return s(b) - s(a) || c(b) - c(a);
  });
}

/** 並べ方ごとの、並べ替えに使う値の名前 (知らせ用) */
export const ORDER_LABELS: Record<CandidateOrder, string> = { count: "前例", score: "評価値", engine: "エンジン" };

/**
 * 数字キーで足す手: 表 (sortCandidates で並べた行) の上から、並べ替えに使っている値のある手を n 手。
 * 前例順なら前例のある手、評価値順なら評価値のある手、エンジン順ならエンジンの値のある手だけ数える。
 */
export function topCandidates(rows: readonly CandidateRow[], order: CandidateOrder, n: number): string[] {
  const has = (r: CandidateRow) => (order === "engine" ? r.engine !== null : order === "score" ? r.sortScore !== null : (r.count ?? 0) > 0);
  return rows
    .filter(has)
    .slice(0, n)
    .map((r) => r.usi);
}

// ---- 前例 -----------------------------------------------------------------

/** 終局の理由の日本語 (棋譜欄の終局と同じ言葉。KC2 kifudb/query.py の REASON_JA と同じ) */
export { endReasonLabel } from "../core/formats/gameEnd";
export const resultLabel = (result: string): string => ({ black: "先手", white: "後手", draw: "引分" })[result] ?? "";

/**
 * 日時 (旧 KiriCompass と同じ "YYYY/MM/DD HH:MM")。時刻は取り先が返したもの (478shogi API も 2026-11 から返す)。
 * 時刻の無い応答 (それより前の API) では、floodgate だけ棋譜 URL (対局 ID の末尾の開始時刻 14 桁) から補う。
 */
export function precedentDate(g: PrecedentGame): string {
  const date = g.date.replaceAll("-", "/");
  if (g.time) return `${date} ${g.time}`;
  const stamp = g.url ? /\+(\d{14})\.html$/.exec(g.url)?.[1] : undefined;
  if (stamp && stamp.slice(0, 8) === g.date.replaceAll("-", "")) return `${date} ${stamp.slice(8, 10)}:${stamp.slice(10, 12)}`;
  return date;
}

/** 出典の短い名前 (大会の回はURLから分かるときだけ) */
export function sourceLabel(g: PrecedentGame): string {
  if (g.source === "floodgate" || g.source === "wdoor") return "fg";
  if (g.source === "wcsc") {
    const m = g.url ? /\/(wcs[co])(\d+)\//i.exec(g.url) : null;
    return m ? `${m[1].toUpperCase()}${m[2]}` : "WCSC";
  }
  if (g.source === "denryusen") return "電竜戦";
  if (g.source === "sfen") return ".sfen";
  return g.source || "—";
}

/** 前例の指し手の表記 (候補手と同じ ▲△ つきの KI2)。指し手が無ければ "" (この局面で終局)。 */
export function precedentMoveLabels(sfen: string, games: readonly PrecedentGame[]): string[] {
  const position = Position.newBySFEN(`${sfen} 1`);
  const cache = new Map<string, string>();
  return games.map((g) => {
    if (!g.moveUsi) return "";
    let s = cache.get(g.moveUsi);
    if (s === undefined) {
      const move = position?.createMoveByUSI(g.moveUsi);
      s = position && move ? japaneseMove(position, move, undefined, { mark: true }) : g.moveUsi;
      cache.set(g.moveUsi, s);
    }
    return s;
  });
}
