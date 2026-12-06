// 前例の取り先。いまは 478shogi API (https://api.478shogi.com) だけ。
// ローカルの KiriCompass DB (KC2 の csa.db など) を足すときは PrecedentSource を実装して差し替える。
//
// API (前例 DB は KC2 の kifudb/query.py で引く) は次のとおり:
// - /api/candidates?sfen=&limit=&precedents=0 … 候補手の集計 (position_stats)
// - /api/precedents?sfen=&order=newest|oldest&limit=&cursor=&rank=&q= … 前例一覧を 1 ページ (続きは nextCursor)。
//   q は対局者名の検索式 (nameQuery.ts)。API は受け取った q をそのまま返す (返さなければ絞り込みに対応していない)
// - /api/kifu?id=db:N … その対局の CSA (kifudb.export.game_to_csa)
// 送るのはいまの局面の SFEN (手数なし) と対局 ID、絞り込んだときはその検索式だけ。CORS が開いていて認証は無い。
// 毎秒 8 件ほどの制限があるので、同じ局面は使い回し (少し古くなってよい)、古い要求は取り消す。

import { importCSA } from "tsshogi";
import { flipSfen, flipUsi } from "../core/shogi/board";
import { flipNameQuery } from "./nameQuery";

export interface CandidateStat {
  usi: string;
  count: number;
  blackWins: number;
  whiteWins: number;
  draws: number;
}

export interface CandidateStats {
  /** 手数を除いた SFEN */
  sfen: string;
  /** この局面の前例の数 (対局の数ではない。同じ対局が同じ局面を 2 回通れば 2 件) */
  total: number;
  candidates: CandidateStat[];
}

export type GameResult = "black" | "white" | "draw" | "";

export interface PrecedentGame {
  id: string;
  /** "YYYY-MM-DD" */
  date: string;
  /** "HH:MM" (対局の開始時刻。分かるときだけ) */
  time?: string;
  black: string;
  white: string;
  /** この局面で指した手 (ここで終局したら "") */
  moveUsi: string;
  result: GameResult;
  endReason: string;
  /** この局面に着いた手数 */
  ply: number;
  plyCount: number;
  source: string;
  /** 対局ページ (無ければ null) */
  url: string | null;
}

export type PrecedentOrder = "newest" | "oldest";

export interface PrecedentPage {
  sfen: string;
  order: PrecedentOrder;
  /** 対局者名の絞り込み (nameQuery.ts の検索式。"" = 絞り込まない) */
  q: string;
  games: PrecedentGame[];
  /** 最初のページだけ: この局面の前例の総数と、DB の収録範囲 (総数は絞り込まないときだけ使う) */
  total?: number;
  coverage?: { oldest: string; newest: string };
  /** 続きがあれば、その取り方 */
  next: { cursor: string; rank: number } | null;
  /** 絞り込みで探すのに時間がかかり、途中で打ち切った (続きがあれば、そこから探し直せる) */
  truncated?: boolean;
}

export interface GameRecord {
  /** 開始局面 (手数を除いた SFEN) */
  initialSfen: string;
  moves: string[];
  /**
   * 棋譜のコメント。comments[i] は i 手目を指した局面 (0 = 開始局面) のもの。無い局面は "" か範囲外。
   * floodgate の対局なら、指した側のエンジンの評価値と読み筋 ("* 41 -8384FU …")
   */
  comments?: string[];
}

export interface PrecedentSource {
  readonly name: string;
  /** 取得済みなら同期で返す (局面を戻ったときに待ち表示を挟まない) */
  peekCandidates(sfen: string): CandidateStats | undefined;
  candidates(sfen: string, signal?: AbortSignal): Promise<CandidateStats>;
  /** q は対局者名の検索式 ("" = 絞り込まない)。候補手 (candidates) は絞り込まない */
  peekPrecedents(sfen: string, order: PrecedentOrder, q: string): PrecedentPage | undefined;
  precedents(sfen: string, order: PrecedentOrder, q: string, after?: PrecedentPage["next"], signal?: AbortSignal): Promise<PrecedentPage>;
  game(id: string, signal?: AbortSignal): Promise<GameRecord>;
}

/** 手数を除いた SFEN ("盤面 手番 持駒")。 */
export const sfenMain = (sfen: string): string => sfen.trim().split(/\s+/).slice(0, 3).join(" ");

// ---- 応答の検証 (形が違えば例外。0 件とは扱わない) ------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const USI_RE = /^(?:[1-9][a-i][1-9][a-i]\+?|[PLNSGBR]\*[1-9][a-i])$/;
/** 開始時刻 "HH:MM" (秒が付いていても分まで) */
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::\d{2})?$/;

function bad(what: string): never {
  throw new Error(`前例の応答が不正です (${what})`);
}

function checkSfen(value: Record<string, unknown>, sfen: string): void {
  // 別の局面の応答を混ぜない
  if (typeof value.sfen !== "string" || sfenMain(value.sfen) !== sfenMain(sfen)) bad("局面が一致しません");
}

export function parseCandidates(value: unknown, sfen: string): CandidateStats {
  if (!isObject(value) || !Array.isArray(value.candidates) || !isCount(value.totalExamples)) bad("候補手");
  checkSfen(value, sfen);
  const candidates = value.candidates.map((c): CandidateStat => {
    if (!isObject(c) || typeof c.usi !== "string" || !USI_RE.test(c.usi)) bad("候補手");
    if (!isCount(c.count) || !isCount(c.blackWins) || !isCount(c.whiteWins) || !isCount(c.draws)) bad("候補手の数");
    return { usi: c.usi, count: c.count, blackWins: c.blackWins, whiteWins: c.whiteWins, draws: c.draws };
  });
  return { sfen: sfenMain(sfen), total: value.totalExamples, candidates };
}

/** http(s) の URL だけ通す (javascript: などを開かない)。 */
export function safeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export function parsePrecedents(value: unknown, sfen: string, order: PrecedentOrder, q = ""): PrecedentPage {
  if (!isObject(value) || !Array.isArray(value.precedents)) bad("前例一覧");
  checkSfen(value, sfen);
  // 絞り込んでいない一覧を、絞り込んだように見せない (API は送った q をそのまま返す約束)
  if (q && value.q !== q) throw new Error("前例の API が対局者の絞り込みに対応していません");
  const games = value.precedents.map((g): PrecedentGame => {
    if (!isObject(g) || typeof g.id !== "string" || !isCount(g.ply)) bad("前例一覧");
    const moveUsi = str(g.moveUsi);
    if (moveUsi && !USI_RE.test(moveUsi)) bad("前例の指し手");
    const result = str(g.result);
    // 時刻は 2026-11 から返る (前は日付だけ。floodgate 以外は時刻が分からなかった)
    const time = TIME_RE.exec(str(g.time));
    return {
      id: g.id,
      date: str(g.date),
      ...(time ? { time: `${time[1]}:${time[2]}` } : {}),
      black: str(g.black),
      white: str(g.white),
      moveUsi,
      result: result === "black" || result === "white" || result === "draw" ? result : "",
      endReason: str(g.endReason),
      ply: g.ply,
      plyCount: isCount(g.plyCount) ? g.plyCount : 0,
      source: str(g.source),
      url: safeUrl(g.url),
    };
  });
  const page: PrecedentPage = { sfen: sfenMain(sfen), order, q, games, next: null };
  if (isCount(value.total)) page.total = value.total;
  if (typeof value.dbOldest === "string" && typeof value.dbNewest === "string" && value.dbOldest) {
    page.coverage = { oldest: value.dbOldest, newest: value.dbNewest };
  }
  if (typeof value.nextCursor === "string" && value.nextCursor && isCount(value.nextRank)) {
    page.next = { cursor: value.nextCursor, rank: value.nextRank };
  }
  if (value.truncated === true) page.truncated = true;
  return page;
}

/** CSA の棋譜から、開始局面と本譜の指し手 (USI)、棋譜のコメント ('* の行)。 */
export function parseGameCsa(text: string): GameRecord {
  const record = importCSA(text);
  if (record instanceof Error) throw new Error(`棋譜を読めませんでした: ${record.message}`);
  const moves: string[] = [];
  const comments: string[] = [record.first.comment.trim()];
  for (let node = record.first.next; node; node = node.next) {
    const mv = node.move;
    const c = node.comment.trim();
    if (!("usi" in mv)) {
      // 投了などに付いたコメントは、その直前の局面に (棋譜を読み込むときと同じ)
      if (c) comments[moves.length] = comments[moves.length] ? `${comments[moves.length]}\n${c}` : c;
      break;
    }
    moves.push(mv.usi);
    comments.push(c);
  }
  const game: GameRecord = { initialSfen: sfenMain(record.initialPosition.sfen), moves };
  if (comments.some(Boolean)) game.comments = comments;
  return game;
}

// ---- 478shogi API -----------------------------------------------------------

const TTL = 5 * 60_000;
const CACHE = 256;

export class Cache<T> {
  private map = new Map<string, { time: number; value: T }>();
  get(key: string): T | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.time > TTL) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }
  set(key: string, value: T): void {
    this.map.delete(key);
    this.map.set(key, { time: Date.now(), value });
    while (this.map.size > CACHE) this.map.delete(this.map.keys().next().value!);
  }
}

export const PAGE_SIZE = 100;

/** 前例一覧のキャッシュの鍵 (並び順・絞り込み・局面) */
export const pageKey = (sfen: string, order: PrecedentOrder, q: string): string => `${order}\n${q}\n${sfenMain(sfen)}`;

/**
 * 要求の発行を毎秒 qps 件 (まとめては burst 件) までにする (トークンバケツ)。どの 1 秒を取っても
 * burst + qps 件まで。478shogi API は IP ごとに毎秒 8 件ほどで制限するので、その下に収める。待っている間に取り消された要求は発行しない
 * (局面を速く動かすと、待ちの要求は次の局面の要求に置き換わる)。
 */
export class RateLimiter {
  private tokens: number;
  private last: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly qps: number,
    private readonly burst: number,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.tokens = burst;
    this.last = now();
  }

  /** 1 件分を受け取るまで待つ。先に並んだ要求から順に。 */
  acquire(signal?: AbortSignal): Promise<void> {
    const turn = this.queue.then(() => this.take(signal));
    // 取り消された要求で後ろが止まらないように、列には失敗を流さない
    this.queue = turn.catch(() => {});
    return turn;
  }

  private async take(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const t = this.now();
      this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.qps);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const wait = Math.ceil(((1 - this.tokens) / this.qps) * 1000);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, wait);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
  }
}

export class ApiPrecedentSource implements PrecedentSource {
  readonly name = "478shogi API";
  private readonly cands = new Cache<CandidateStats>();
  private readonly pages = new Cache<PrecedentPage>();
  private readonly games = new Cache<GameRecord>();

  constructor(
    private readonly base = "https://api.478shogi.com",
    private readonly request: typeof fetch = (...a) => fetch(...a),
    /** 候補手・前例一覧・棋譜のすべての要求で共有する (どの 1 秒も 3 + 5 = 8 件まで) */
    private readonly limiter = new RateLimiter(5, 3),
  ) {}

  private async get(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    await this.limiter.acquire(signal);
    const url = new URL(path, this.base);
    url.search = new URLSearchParams(params).toString();
    let res: Response;
    try {
      res = await this.request(url, { signal, credentials: "omit", cache: "no-store" });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") throw e;
      throw new Error("前例 API に接続できません");
    }
    if (res.status === 429) throw new Error("前例 API の利用が混み合っています (少し待ってください)");
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(isObject(body) && typeof body.error === "string" ? body.error : `前例 API がエラーを返しました (${res.status})`);
    }
    return res;
  }

  peekCandidates(sfen: string): CandidateStats | undefined {
    return this.cands.get(sfenMain(sfen));
  }

  async candidates(sfen: string, signal?: AbortSignal): Promise<CandidateStats> {
    const key = sfenMain(sfen);
    const hit = this.cands.get(key);
    if (hit) return hit;
    const res = await this.get("/api/candidates", { sfen: key, limit: "128", precedents: "0" }, signal);
    const value = parseCandidates(await res.json(), key);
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
    const params: Record<string, string> = { sfen: key, order, limit: String(PAGE_SIZE) };
    if (after) Object.assign(params, { cursor: after.cursor, rank: String(after.rank) });
    if (q) params.q = q;
    const res = await this.get("/api/precedents", params, signal);
    const page = parsePrecedents(await res.json(), key, order, q);
    if (!after) this.pages.set(cacheKey, page);
    return page;
  }

  async game(id: string, signal?: AbortSignal): Promise<GameRecord> {
    const hit = this.games.get(id);
    if (hit) return hit;
    const res = await this.get("/api/kifu", { id }, signal);
    const record = parseGameCsa(await res.text());
    this.games.set(id, record);
    return record;
  }
}

// ---- 先後反転 -------------------------------------------------------------

const swapResult = (r: GameResult): GameResult => (r === "black" ? "white" : r === "white" ? "black" : r);

function flipStats(s: CandidateStats, sfen: string): CandidateStats {
  return {
    sfen: sfenMain(sfen),
    total: s.total,
    candidates: s.candidates.map((c) => ({ ...c, usi: flipUsi(c.usi), blackWins: c.whiteWins, whiteWins: c.blackWins })),
  };
}

function flipPage(p: PrecedentPage, sfen: string, q: string): PrecedentPage {
  return {
    ...p,
    sfen: sfenMain(sfen),
    q,
    games: p.games.map((g) => ({
      ...g,
      black: g.white,
      white: g.black,
      moveUsi: g.moveUsi ? flipUsi(g.moveUsi) : "",
      result: swapResult(g.result),
    })),
  };
}

/**
 * 先後反転した局面の前例を、いまの局面の向きに直して返す取り先 (「反転を探す」)。
 * 指し手・先手後手・勝敗を入れ替えるので、表はいまの局面の向きのまま読める。
 * 対局者の絞り込みも画面の向きで読む (「先手 X」は、引く局面では後手の X)。
 */
export class FlippedPrecedentSource implements PrecedentSource {
  private stats = new WeakMap<CandidateStats, CandidateStats>();
  private pages = new WeakMap<PrecedentPage, PrecedentPage>();

  constructor(private readonly base: PrecedentSource) {}

  get name(): string {
    return `${this.base.name} (反転)`;
  }

  private mapStats(s: CandidateStats, sfen: string): CandidateStats {
    let out = this.stats.get(s);
    if (!out) this.stats.set(s, (out = flipStats(s, sfen)));
    return out;
  }

  private mapPage(p: PrecedentPage, sfen: string, q: string): PrecedentPage {
    let out = this.pages.get(p);
    if (!out) this.pages.set(p, (out = flipPage(p, sfen, q)));
    return out;
  }

  peekCandidates(sfen: string): CandidateStats | undefined {
    const s = this.base.peekCandidates(flipSfen(sfen));
    return s && this.mapStats(s, sfen);
  }

  async candidates(sfen: string, signal?: AbortSignal): Promise<CandidateStats> {
    return this.mapStats(await this.base.candidates(flipSfen(sfen), signal), sfen);
  }

  peekPrecedents(sfen: string, order: PrecedentOrder, q: string): PrecedentPage | undefined {
    const p = this.base.peekPrecedents(flipSfen(sfen), order, flipNameQuery(q));
    return p && this.mapPage(p, sfen, q);
  }

  async precedents(sfen: string, order: PrecedentOrder, q: string, after?: PrecedentPage["next"], signal?: AbortSignal): Promise<PrecedentPage> {
    return this.mapPage(await this.base.precedents(flipSfen(sfen), order, flipNameQuery(q), after, signal), sfen, q);
  }

  async game(id: string, signal?: AbortSignal): Promise<GameRecord> {
    const r = await this.base.game(id, signal);
    // コメントは持ってこない: floodgate の評価値・読み筋は元の向きの手と先後で書かれていて、反転した棋譜では食い違う
    return { initialSfen: sfenMain(flipSfen(r.initialSfen)), moves: r.moves.map(flipUsi) };
  }
}
