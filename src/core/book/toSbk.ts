// Book → .sbk。変更していない局面は元のバイト列をそのまま使う。
// ShogiGUI のハッシュ関数は非公開なので、新しい局面の BoardKey / HandKey は作れない
// (BookConv と ShogiHome も 0 で書いている)。新しい局面が 1 つでもあれば全局面を 0 にする:
// 全局面が 0 のファイルは ShogiGUI が計算し直すが、元の値と 0 が混ざったファイルは 0 のまま持ち、
// 新しい局面を引けない (確認キットの 01 / 02。docs/SBK_FORMAT.md)。

import { type SbkFile, headerFields } from "../sbk/codec";
import { EXT_BODY_PARENT, EXT_RULE, readVarintField, varintField } from "../sbk/ext";
import type { Book } from "./book";
import { computeBodies } from "./unfold";

export interface SaveReport {
  stateCount: number;
  moveCount: number;
  /** 元のバイト列をそのまま使った局面の数 */
  copied: number;
  /** 辿れなくなって取り除いた局面の数 */
  dropped: number;
  /** ハッシュを 0 にした局面の数 (新しい局面があれば全局面) */
  zeroKeyed: number;
  /** 本体の指定を独自フィールドに書いた局面の数 (既定の位置と違うもの) */
  bodyExt: number;
}

/**
 * mixedKeys: 新しい局面だけ 0 にして、元のハッシュを残す (確認キットの 02 を作るためだけ)。
 */
export function bookToSbk(book: Book, opts: { mixedKeys?: boolean } = {}): { file: SbkFile; report: SaveReport } {
  const base = book.base;
  const n = book.stateCount;
  // ルートと、読み込み時に辿れなかった局面 (中身を知らないので残す) から辿れるものを残す
  const extra: number[] = [];
  for (let s = 0; s < book.baseStateCount; s++) if (book.originalUnreachable[s]) extra.push(s);
  const keep = book.reachable(extra);

  const newId = new Int32Array(n).fill(-1);
  let count = 0;
  for (let s = 0; s < n; s++) if (keep[s]) newId[s] = count++;

  // 本体: 指定 (book.bodyParent) そのものを、既定 (全部の開始局面から見た最も短い出現。開き直すとこれになる) と
  // 違う局面だけ独自フィールドに書く。どの開始局面のツリーも、開き直したときに同じ指定から同じ形になる。
  // 指定が無い・消えた局面を指している局面は、どのツリーでも方針どおりの出現が本体。書かずにおくと開き直したときに
  // 既定の指定が付くので、それで形が変わりうるときだけ「指定なし」(自分自身の Id。そういう枝は無いので、どのツリーでも使えない) を書く。
  const designated = book.bodyParent;
  const canonical = computeBodies(book, book.roots, "shortest");
  const roots = book.roots;
  let byRule: Int32Array[] | null = null;
  const needBody = (s: number): number => {
    const p = designated[s];
    if (p >= 0 && p < n && keep[p]) return p !== canonical[s] ? p : -1;
    if (canonical[s] < 0) return -1;
    // 開始局面が 1 つで方針が「最も短い」なら、既定の指定 = 方針どおりの出現
    if (roots.length === 1 && book.rule === "shortest") return -1;
    byRule ??= roots.map((r) => computeBodies(book, [r], book.rule));
    for (const b of byRule) if (b[s] >= 0 && b[s] !== canonical[s]) return s;
    return -1;
  };

  let hasNewState = false;
  for (let s = book.baseStateCount; s < n && !hasNewState; s++) hasNewState = keep[s] === 1;
  const zeroAll = hasNewState && !opts.mixedKeys;

  const boardKeyLo = new Uint32Array(count);
  const boardKeyHi = new Uint32Array(count);
  const handKey = new Uint32Array(count);
  const games = new Int32Array(count);
  const wonBlack = new Int32Array(count);
  const wonWhite = new Int32Array(count);
  const movesStart = new Uint32Array(count + 1);
  const positions = new Map<number, string>();
  const comments = new Map<number, string>();
  const evals = new Map<number, Uint8Array[]>();
  const stateUnknown = new Map<number, Uint8Array[]>();
  const moveUnknown = new Map<number, Uint8Array[]>();
  const rawSource = new Int32Array(count).fill(-1);

  let moveTotal = 0;
  for (let s = 0; s < n; s++) if (keep[s]) moveTotal += book.moveCount(s);
  const moveCode = new Int32Array(moveTotal);
  const moveMark = new Int32Array(moveTotal);
  const moveWeight = new Int32Array(moveTotal);
  const moveNext = new Int32Array(moveTotal);

  let k = 0;
  let copied = 0;
  let zeroKeyed = 0;
  let bodyExt = 0;
  for (let s = 0; s < n; s++) {
    const id = newId[s];
    if (id < 0) continue;
    movesStart[id] = k;
    const fromBase = s < book.baseStateCount;
    if (fromBase) {
      if (!zeroAll) {
        boardKeyLo[id] = base!.boardKeyLo[s];
        boardKeyHi[id] = base!.boardKeyHi[s];
        handKey[id] = base!.handKey[s];
      } else zeroKeyed++;
      games[id] = base!.games[s];
      wonBlack[id] = base!.wonBlack[s];
      wonWhite[id] = base!.wonWhite[s];
      // 本体の独自フィールドは書き直すので除き、ほかの知らないフィールドは残す
      const unk = base!.stateUnknown.get(s)?.filter((raw) => readVarintField(raw, EXT_BODY_PARENT) === null);
      if (unk?.length) stateUnknown.set(id, unk);
    } else {
      games[id] = 1;
      zeroKeyed++;
    }
    const rootSfen = book.rootSfen.get(s);
    if (rootSfen !== undefined) positions.set(id, rootSfen);
    const comment = book.comment(s);
    if (comment) comments.set(id, comment);
    const ev = book.evalsRaw(s);
    if (ev.length) evals.set(id, ev);

    let renumbered = id !== s;
    const m = book.moveCount(s);
    for (let i = 0; i < m; i++, k++) {
      const rec = book.move(s, i);
      moveCode[k] = rec.code;
      moveMark[k] = rec.mark;
      moveWeight[k] = rec.weight;
      const t = rec.next >= 0 ? newId[rec.next] : -1;
      moveNext[k] = t;
      if (t !== rec.next) renumbered = true;
      if (rec.unknown) moveUnknown.set(k, rec.unknown);
    }
    const want = needBody(s);
    if (want >= 0) {
      stateUnknown.set(id, [...(stateUnknown.get(id) ?? []), varintField(EXT_BODY_PARENT, newId[want])]);
      bodyExt++;
    }
    // 元のバイト列に書かれていた指定のままなら、元のバイト列を使える
    // (既定と同じ値が書かれていたファイルも、開いて保存しただけなら元のまま)
    const loaded = fromBase ? (book.loadedBody.get(s) ?? -1) : -1;
    const bodySame = (want === loaded || (loaded >= 0 && loaded === designated[s])) && (loaded < 0 || newId[loaded] === loaded);
    if (!zeroAll && fromBase && bodySame && !book.dirty.has(s) && !renumbered && base!.rawSource && base!.rawSource[s] >= 0) {
      rawSource[id] = base!.rawSource[s];
      copied++;
    }
  }
  movesStart[count] = k;

  // 作者・説明を変えたときだけ作り直す。それ以外のトップレベルのフィールドは残す。
  const otherTop = (base?.topBefore ?? []).filter(
    (raw) => raw[0] >> 3 !== 1 && raw[0] >> 3 !== 2 && readVarintField(raw, EXT_RULE) === null,
  );
  const ruleField = book.rule === "longest" ? [varintField(EXT_RULE, 1)] : [];
  const topBefore =
    book.headerChanged || !base || book.rule !== book.loadedRule
      ? [...headerFields(book.author, book.description), ...otherTop, ...ruleField]
      : base.topBefore;
  const file: SbkFile = {
    author: book.author,
    description: book.description,
    stateCount: count,
    boardKeyLo,
    boardKeyHi,
    handKey,
    games,
    wonBlack,
    wonWhite,
    positions,
    comments,
    evals,
    movesStart,
    moveCode,
    moveMark,
    moveWeight,
    moveNext,
    stateUnknown,
    moveUnknown,
    topBefore,
    topAfter: base ? base.topAfter : [],
    rawSource,
    source: base?.source,
    sourceSpan: base?.sourceSpan,
  };
  return {
    file,
    report: { stateCount: count, moveCount: moveTotal, copied, dropped: n - count, zeroKeyed, bodyExt },
  };
}
