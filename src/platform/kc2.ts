// ローカルの KiriCompass (KC2) 前例 DB を前例の取り先にする (デスクトップ版だけ)。
// DB を読むのは Rust 側 (src-tauri/src/kc2.rs)。ここでは KC2 の値を画面の形に直す:
// move16 → USI、勝敗、対局ページの URL (KC2 kifudb/query.py の game_url と同じ規則)。

import { HIRATE_SFEN } from "../core/shogi/board";
import { invoke } from "./desktop";
import {
  Cache,
  type CandidateStats,
  type GameRecord,
  type GameResult,
  PAGE_SIZE,
  type PrecedentGame,
  type PrecedentOrder,
  type PrecedentPage,
  type PrecedentSource,
  pageKey,
  sfenMain,
} from "./precedents";

/** KC2 の move16 (cshogi 互換) → USI。打つ手は移動元 = 81 + 駒 (歩香桂銀金角飛)、成りは bit 14。 */
export function kc2Move16ToUsi(code: number): string {
  const sq = (v: number) => `${Math.floor(v / 9) + 1}${String.fromCharCode(97 + (v % 9))}`;
  const to = code & 0x7f;
  const from = (code >> 7) & 0x7f;
  if (from >= 81) return `${"PLNSGBR"[from - 81]}*${sq(to)}`;
  return `${sq(from)}${sq(to)}${code & (1 << 14) ? "+" : ""}`;
}

// ---- 対局ページの URL (KC2 query.py の game_url と同じ) ---------------------------

const DENRYU_PREFIX: Record<string, string> = {
  dr7tsec: "dr7_tsec7",
  shishio3: "dr2_exhi2",
  dr2ex2: "dr2_exhi2",
  dr2long: "dr2_exhi1",
  donou3: "dr4_patronage_do3",
  drjikken: "dr4_sakura",
  dr1t4: "dr1_production",
  dr1tsec1: "dr2_tsec",
};
const DENRYU_RULES: Array<[RegExp, string]> = [
  [/^dr(\d+)pro?d/, "dr$1_production"],
  [/^dr(\d+)tsec/, "dr$1_tsec"],
  [/^dr(\d+)hd(\d+)/, "dr$1_hardware$2"],
  [/^dr(\d+)sakura/, "dr$1_sakura"],
];
const DENRYU_EVENT: Record<string, string> = {
  "dr2tsec+buoy_wakis1_t-1_27_suisho98_suisho99-300-2F+suisho98+suisho99+20210720231132": "dr2_exhi1",
};

function denryusenTournament(event: string): string | null {
  if (DENRYU_EVENT[event]) return DENRYU_EVENT[event];
  const prefix = event.split("+", 1)[0];
  if (DENRYU_PREFIX[prefix]) return DENRYU_PREFIX[prefix];
  for (const [re, to] of DENRYU_RULES) {
    // Python の re.match と同じく先頭から。置き換えるのは一致した部分だけ (残りは付けたまま)
    const m = re.exec(prefix);
    if (m) return prefix.replace(re, to);
  }
  return null;
}

function wcscUrl(event: string): string | null {
  let kind: string;
  let num: number;
  const m = /^(wcsc|wcso)(\d+)/i.exec(event);
  if (m) {
    kind = m[1].toLowerCase();
    num = Number(m[2]);
  } else if (/^wcsc_f\d/i.test(event)) {
    kind = "wcsc";
    num = 28;
  } else return null;
  // 公式棋譜集の配布名からはライブビューアの対局 ID を復元できない
  if (/^wcsc\d+-[ulf]\d+-/i.test(event)) return null;
  if (kind === "wcso") return `http://live4.computer-shogi.org/wcso${num}/kifu/${event}.html`;
  if (num >= 36) return `https://www.computer-shogi.org/live/wcsc${num}/html/${event.replaceAll("+", "_")}.html`;
  if (num >= 33) return `http://live4.computer-shogi.org/wcsc${num}/html/${event}.html`;
  if (num >= 28) return `http://live4.computer-shogi.org/wcsc${num}/kifu/${event}.html`;
  return null;
}

export function kc2GameUrl(source: string, event: string, startedAt: string, ply: number | null): string | null {
  if (event.includes("#指定局面")) return null;
  if ((source === "floodgate" || source === "wdoor") && startedAt) {
    return `https://wdoor.c.u-tokyo.ac.jp/shogi/x/${startedAt.slice(0, 10).replaceAll("-", "/")}/${event}.html`;
  }
  if (source === "denryusen") {
    const t = denryusenTournament(event);
    if (!t) return null;
    if (t.startsWith("dr1_")) return `https://denryu-sen.jp/denryusen/${t}/dist/denryusen_single.html#${event}`;
    return `https://denryu-sen.jp/denryusen/${t}/dist/#/${event}${ply ? `/${ply}` : ""}`;
  }
  if (source === "wcsc") return wcscUrl(event);
  return null;
}

// ---- 取り先 -----------------------------------------------------------------

interface RawCandidate {
  mv: number;
  count: number;
  blackWins: number;
  whiteWins: number;
  draws: number;
}
interface RawRow {
  gameId: number;
  event: string;
  source: string;
  startedAt: string;
  black: string;
  white: string;
  nextMove: number;
  result: number | null;
  endReason: string;
  ply: number;
  plyCount: number;
  sortKey: number;
}
interface RawPage {
  rows: RawRow[];
  /** 絞り込まないときだけ */
  total: number | null;
  oldest: string | null;
  newest: string | null;
  /** 続きを探す位置 (最後に見た行の sort_key, game_id, ply) */
  next: [number, number, number] | null;
  /** 絞り込みで時間がかかり、途中で打ち切った (next から続きを探せる) */
  truncated: boolean;
}

export type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const RESULT: Record<number, GameResult> = { 0: "draw", 1: "black", 2: "white" };

export function rowToGame(r: RawRow): PrecedentGame {
  return {
    id: `kc2:${r.gameId}`,
    date: r.startedAt.slice(0, 10),
    time: /^\d{4}-\d{2}-\d{2} (\d{2}:\d{2})/.exec(r.startedAt)?.[1],
    black: r.black,
    white: r.white,
    moveUsi: r.nextMove ? kc2Move16ToUsi(r.nextMove) : "",
    result: r.result === null ? "" : (RESULT[r.result] ?? ""),
    endReason: r.endReason,
    ply: r.ply,
    plyCount: r.plyCount,
    source: r.source,
    url: kc2GameUrl(r.source, r.event, r.startedAt, r.ply),
  };
}

export class LocalPrecedentSource implements PrecedentSource {
  private readonly cands = new Cache<CandidateStats>();
  private readonly pages = new Cache<PrecedentPage>();

  constructor(
    readonly name: string,
    /** DB のパス */
    readonly path: string,
    private readonly call: Invoke = invoke,
  ) {}

  peekCandidates(sfen: string): CandidateStats | undefined {
    return this.cands.get(sfenMain(sfen));
  }

  async candidates(sfen: string, signal?: AbortSignal): Promise<CandidateStats> {
    const key = sfenMain(sfen);
    const hit = this.cands.get(key);
    if (hit) return hit;
    const raw = await this.call<RawCandidate[]>("kc_candidates", { path: this.path, sfen: key });
    signal?.throwIfAborted();
    const value: CandidateStats = {
      sfen: key,
      // 総数はここで終局した対局も含める (478shogi API の totalExamples と同じ)
      total: raw.reduce((n, c) => n + c.count, 0),
      candidates: raw
        .filter((c) => c.mv !== 0)
        .map((c) => ({ usi: kc2Move16ToUsi(c.mv), count: c.count, blackWins: c.blackWins, whiteWins: c.whiteWins, draws: c.draws })),
    };
    this.cands.set(key, value);
    return value;
  }

  peekPrecedents(sfen: string, order: PrecedentOrder, q: string): PrecedentPage | undefined {
    return this.pages.get(pageKey(sfen, order, q));
  }

  async precedents(sfen: string, order: PrecedentOrder, q: string, after?: PrecedentPage["next"], signal?: AbortSignal): Promise<PrecedentPage> {
    const key = sfenMain(sfen);
    const cacheKey = pageKey(sfen, order, q);
    if (!after) {
      const hit = this.pages.get(cacheKey);
      if (hit) return hit;
    }
    const cursor = after ? after.cursor.split(":").map(Number) : null;
    // 絞り込みは Rust 側 (kc2.rs の NameQuery。KC2 と同じ記法)。新しい要求が来たら、前の走査は Rust 側で止まる
    const raw = await this.call<RawPage>("kc_precedents", {
      path: this.path,
      sfen: key,
      newest: order === "newest",
      after: cursor,
      limit: PAGE_SIZE,
      q: q || null,
    });
    signal?.throwIfAborted();
    const page: PrecedentPage = {
      sfen: key,
      order,
      q,
      games: raw.rows.map(rowToGame),
      next: raw.next ? { cursor: raw.next.join(":"), rank: (after?.rank ?? 0) + raw.rows.length } : null,
    };
    if (raw.total !== null) page.total = raw.total;
    if (raw.oldest && raw.newest) page.coverage = { oldest: raw.oldest, newest: raw.newest };
    if (raw.truncated) page.truncated = true;
    if (!after) this.pages.set(cacheKey, page);
    return page;
  }

  async game(id: string): Promise<GameRecord> {
    const m = /^kc2:(\d+)$/.exec(id);
    if (!m) throw new Error("この DB の対局ではありません");
    const g = await this.call<{ initialSfen: string | null; moves: number[] }>("kc_game", { path: this.path, gameId: Number(m[1]) });
    const moves: string[] = [];
    for (const code of g.moves) {
      if (!code) break;
      moves.push(kc2Move16ToUsi(code));
    }
    return { initialSfen: sfenMain(g.initialSfen ?? HIRATE_SFEN), moves };
  }
}
