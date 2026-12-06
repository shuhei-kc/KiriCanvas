// 閲覧定跡: 編集している定跡とは別に、読み取り専用で開いて候補手の評価値・深さを見るための定跡。
//
// - やねうら王 .ybb / .db は全部は読まない (yaneBook.ts)。.sbk は既存の読み込みで全部読み、
//   引くのに要るものだけを残す (book/lookup.ts。元のバイト列や保存用の配列は持ち続けない)。
// - やねうら王形式は直接の局面に手が無いときだけ先後反転した局面を引き、手を元の向きに戻す
//   (やねうら王の FlippedBook・ShogiHome と同じ順)。評価値は手番側から見た値なので、
//   反転しても同じ指し手番の側から見た値のまま使える。
// - .sbk の評価値は到達局面に記録された最初の解析 (ツリーのノードと同じ) をそのまま出す (先手から見た値)。
//   反転して引くと先手と後手が入れ替わるので、反転しては引かない。

import { Book } from "../book/book";
import type { BookLookup } from "../book/lookup";
import { Board, flipSfen, flipUsi } from "../shogi/board";
import { type BlobLike, PagedSource } from "./byteSource";
import { type BookProbe, type RefMove, YaneDbBook, YbbBook } from "./yaneBook";

export type { RefMove } from "./yaneBook";

export interface ReferenceEntry {
  moves: RefMove[];
  /** 先後反転した局面で見つかった */
  flipped: boolean;
}

/** 評価値の視点。mover = 指す側 (その局面の手番側)、stored = .sbk の記録 (先手から見た値) */
export type ScoreView = "mover" | "stored";

/**
 * 閲覧定跡のファイル。書き換えを追えるように、開き直せる形で持つ
 * (旧 KiriCompass の yaneura_book.py が検索のたびに更新時刻と大きさを見るのと同じ)。
 */
export interface ReferenceFile {
  /** 変わったかを比べる印 (大きさ + 更新時刻など) */
  stamp(): Promise<string>;
  /** いまの中身を読む口 */
  open(): Promise<ReferenceBlob>;
}

export type ReferenceBlob = BlobLike & { arrayBuffer?(): Promise<ArrayBuffer> };

const CACHE = 4096;
/** ファイルの印を見に行く間隔の下限 (ツリーが何局面も続けて引くので) */
const CHECK_MS = 200;

export class ReferenceBook {
  private readonly cache = new Map<string, ReferenceEntry | null>();
  private readonly pending = new Map<string, Promise<ReferenceEntry | null>>();
  /** ファイルが変わって読み直すたびに増える */
  generation = 0;
  /** 読み直したら呼ぶ (表とツリーを引き直す) */
  onChanged?: () => void;
  checkInterval = CHECK_MS;
  private stamp: string | null;
  private broken: Error | null = null;
  private lastCheck = 0;
  private checking: Promise<boolean> | null = null;

  constructor(
    readonly name: string,
    readonly kind: "ybb" | "db" | "sbk",
    private book: BookProbe,
    private readonly file?: ReferenceFile,
    stamp: string | null = null,
  ) {
    this.stamp = stamp;
  }

  get scoreView(): ScoreView {
    return this.kind === "sbk" ? "stored" : "mover";
  }

  /** 引いたことのある局面なら同期で返す (登録なし = null)。まだなら undefined。 */
  peek(sfen: string): ReferenceEntry | null | undefined {
    return this.cache.get(positionKey(sfen));
  }

  /** ファイルが変わっていたら開き直す。開き直したら true。force なら間隔の下限を無視する。 */
  refresh(force = false): Promise<boolean> {
    if (!this.file) return Promise.resolve(false);
    if (this.checking) return this.checking;
    const now = Date.now();
    if (!force && now - this.lastCheck < this.checkInterval) return Promise.resolve(false);
    this.lastCheck = now;
    this.checking = this.check(this.file).finally(() => (this.checking = null));
    return this.checking;
  }

  /** 印が同じでも開き直す (「再試行」)。 */
  async retry(): Promise<void> {
    await this.checking?.catch(() => {});
    this.stamp = null;
    await this.refresh(true);
  }

  private async check(file: ReferenceFile): Promise<boolean> {
    let stamp: string;
    let failure: Error | null = null;
    try {
      stamp = await file.stamp();
    } catch (e) {
      failure = e as Error;
      stamp = `failed: ${failure.message}`;
    }
    // 同じ印で失敗したものは繰り返さない (書き終われば印が変わる)
    if (stamp === this.stamp) return false;
    this.stamp = stamp;
    this.generation++;
    this.cache.clear();
    this.pending.clear();
    this.broken = failure;
    if (!failure) {
      try {
        this.book = await openProbe(this.kind, await file.open());
      } catch (e) {
        this.broken = e as Error;
      }
    }
    this.onChanged?.();
    return true;
  }

  lookup(sfen: string): Promise<ReferenceEntry | null> {
    const key = positionKey(sfen);
    let p = this.pending.get(key);
    if (!p) {
      const started: Promise<ReferenceEntry | null> = this.load(key).finally(() => {
        if (this.pending.get(key) === started) this.pending.delete(key);
      });
      p = started;
      this.pending.set(key, p);
    }
    return p;
  }

  private async load(key: string): Promise<ReferenceEntry | null> {
    await this.refresh();
    if (this.broken) throw this.broken;
    if (this.cache.has(key)) return this.cache.get(key)!;
    const generation = this.generation;
    let entry: ReferenceEntry | null;
    try {
      entry = await this.find(key);
    } catch (e) {
      // 読んでいる途中で書き換わった: 開き直して引き直す
      if (generation === this.generation && !(await this.refresh(true))) {
        throw (e as Error).name === "NotReadableError" ? new Error("ファイルが書き換えられました。× で閉じて開き直してください") : e;
      }
      return this.load(key);
    }
    if (generation !== this.generation) return this.load(key);
    this.cache.set(key, entry);
    while (this.cache.size > CACHE) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }

  private async find(key: string): Promise<ReferenceEntry | null> {
    const direct = await this.book.probe(key);
    if (direct?.length || this.kind === "sbk") return direct ? { moves: direct, flipped: false } : null;
    const flipped = await this.book.probe(flipSfen(key));
    if (!flipped?.length) return direct ? { moves: direct, flipped: false } : null;
    return { moves: flipped.map((m) => ({ ...m, usi: flipUsi(m.usi) })), flipped: true };
  }
}

/** 手数を除いた正規の SFEN (持駒の順もそろえる)。 */
export function positionKey(sfen: string): string {
  return Board.fromSfen(sfen).sfen();
}

/** .sbk を閲覧定跡として引く口。読むだけなので、引くのに要るものだけを持つ (BookLookup)。 */
class SbkProbe implements BookProbe {
  constructor(private readonly book: BookLookup) {}
  async probe(sfen: string): Promise<RefMove[] | null> {
    const state = this.book.findStateBySfen(sfen);
    if (state < 0) return null;
    const moves: RefMove[] = [];
    for (let i = 0; i < this.book.moveCount(state); i++) {
      const next = this.book.nextOf(state, i);
      // ツリーのノードと同じく、到達局面の最初の解析記録
      const best = next >= 0 ? this.book.firstEval(next) : null;
      moves.push({ usi: this.book.usiOf(state, i), score: best?.value ?? null, depth: best?.depth || null });
    }
    return moves;
  }
}

function kindOf(name: string): ReferenceBook["kind"] {
  if (/\.ybb$/i.test(name)) return "ybb";
  if (/\.db$/i.test(name)) return "db";
  if (/\.sbk$/i.test(name)) return "sbk";
  throw new Error("閲覧定跡にできるのは .ybb / .db (やねうら王) / .sbk です");
}

async function openProbe(kind: ReferenceBook["kind"], blob: ReferenceBlob): Promise<BookProbe> {
  if (kind === "ybb") return YbbBook.open(new PagedSource(blob));
  if (kind === "db") return YaneDbBook.open(new PagedSource(blob));
  const buf = blob.arrayBuffer ? await blob.arrayBuffer() : await blob.slice(0, blob.size).arrayBuffer();
  // Book は索引を作るためだけに使い、ここで手放す (元のバイト列・保存用の配列を持ち続けない)
  return new SbkProbe(Book.fromSbkBytes(new Uint8Array(buf)).toLookup());
}

const isReferenceFile = (v: ReferenceBlob | ReferenceFile): v is ReferenceFile => "stamp" in v;

/** 閲覧定跡を開く。ReferenceFile を渡せば、書き換えを追う。 */
export async function openReferenceBook(name: string, source: ReferenceBlob | ReferenceFile): Promise<ReferenceBook> {
  const kind = kindOf(name);
  if (!isReferenceFile(source)) return new ReferenceBook(name, kind, await openProbe(kind, source));
  const stamp = await source.stamp();
  return new ReferenceBook(name, kind, await openProbe(kind, await source.open()), source, stamp);
}
