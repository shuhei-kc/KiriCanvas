// 手を足す・外すたびに配置を全部やり直さない (大きな定跡で遅くなるので、変わる所だけ直す)。
// そうして直した配置が、全部を配置し直したときと 1 つも違わないことを、でたらめな操作をたくさん重ねて確かめる。

import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { DeleteMove } from "../src/core/book/commands";
import { NODE_BODY, NODE_GONE, NODE_MERGE, bodyWarnings } from "../src/core/book/unfold";
import { type TreeLayout, layoutTree } from "../src/core/layout/treeLayout";
import { Session } from "../src/ui/session";
import { legalMoves, rng } from "./random";

/** いまの表示を、全部を配置し直したものと比べる */
function expectSameAsFull(s: Session, note: string): void {
  const view = s.view;
  const collapsed = s.collapsed;
  // コメントの割り込み (全部を配置するときと同じ列数を渡す)
  const comments = (s as unknown as { commentCols: Map<number, number>; commentColumnsByNode(): Uint8Array });
  const full: TreeLayout = layoutTree(view, s.links.firstChild, s.links.nextSibling, {
    isCollapsed: collapsed.size ? (st) => collapsed.has(st) : undefined,
    commentColumns: comments.commentCols.size ? comments.commentColumnsByNode() : undefined,
  });
  const got = s.layout;
  const cells = (l: TreeLayout) => Array.from({ length: view.size }, (_, i) => `${l.col[i]},${l.row[i]},${l.folded[i]}`);
  const columns = (l: TreeLayout) => l.byColumn.map((list) => [...list]);
  expect({ note, columns: got.columns, rows: got.rows }).toEqual({ note, columns: full.columns, rows: full.rows });
  expect({ note, cells: cells(got) }).toEqual({ note, cells: cells(full) });
  expect({ note, byColumn: columns(got) }).toEqual({ note, byColumn: columns(full) });
  // 警告も、合流の手を足す・外すたびに数え直さず直している
  expect({ note, warnings: s.warnings }).toEqual({ note, warnings: bodyWarnings(view, s.rule) });
}

/** 割り込ませるコメント (列数の違うもの。"" は消す) */
const COMMENTS = ["", "**あ**", "**角換わり腰掛け銀**", "**長いコメントで右の列をいくつも確保する**", "強調なし (割り込まない)"];

/** 手を消したら辿れなくなる局面の数 (ルートから辿れる数の差。Book.unreachableIfRemoved と同じになるはず) */
function lostByCounting(book: Book, state: number, index: number): number {
  const count = (skipState: number, skipIndex: number) => {
    const seen = new Set<number>(book.roots);
    const stack = [...book.roots];
    while (stack.length) {
      const st = stack.pop()!;
      for (let k = 0; k < book.moveCount(st); k++) {
        if (st === skipState && k === skipIndex) continue;
        const t = book.nextOf(st, k);
        if (t >= 0 && !seen.has(t)) {
          seen.add(t);
          stack.push(t);
        }
      }
    }
    return seen.size;
  };
  return count(-1, -1) - count(state, index);
}

/** ツリーを候補順に辿った形と配置 (ノードの番号に依らない書き方) */
function shape(s: Session): string[] {
  const out: string[] = [];
  const v = s.view;
  const walk = (n: number, depth: number) => {
    out.push(`${depth} ${v.kind[n]} ${v.state[n]} ${v.moveIndex[n]} @${s.layout.col[n]},${s.layout.row[n]} ${s.layout.folded[n]}`);
    for (let c = s.links.firstChild[n]; c >= 0; c = s.links.nextSibling[c]) walk(c, depth + 1);
  };
  walk(0, 0);
  return out;
}

/** 同じ定跡を開き直したときと、形・配置・警告・同一局面の出現の数が同じか */
function expectSameAsFresh(s: Session, note: string): void {
  const t = new Session(s.book, "fresh.sbk");
  for (const st of s.collapsed) t.collapsed.add(st);
  if (s.collapsed.size) (t as unknown as { relayout(): void }).relayout();
  expect({ note, shape: shape(s) }).toEqual({ note, shape: shape(t) });
  const warn = (x: Session) => x.warnings.map((w) => `${w.state} ${w.bodyDepth} ${w.preferredDepth}`);
  expect({ note, warnings: warn(s) }).toEqual({ note, warnings: warn(t) });
  // 外したノード以外の本体は、本体の配列と一致する
  for (let n = 0; n < s.view.size; n++) {
    if (s.view.kind[n] === NODE_BODY) expect({ note, n, body: s.view.bodyNode[s.view.state[n]] }).toEqual({ note, n, body: n });
  }
  const states = new Set<number>();
  for (let n = 0; n < t.view.size; n++) if (t.view.state[n] >= 0) states.add(t.view.state[n]);
  for (let n = 0; n < s.view.size; n++) if (s.view.state[n] >= 0 && s.view.kind[n] !== NODE_GONE) states.add(s.view.state[n]);
  for (const st of states) expect({ note, st, occ: s.occurrences(st).length }).toEqual({ note, st, occ: t.occurrences(st).length });
}

function randomEdits(seed: number, steps: number, opts: { collapse: boolean; comments?: boolean; deletes?: boolean }): Session {
  const random = rng(seed);
  const pick = (n: number) => Math.floor(random() * n);
  const s = new Session(Book.create(), "test.sbk");
  for (let step = 0; step < steps; step++) {
    const note = `seed ${seed} step ${step}`;
    const dice = random();
    if (dice < 0.12 && s.history.canUndo) s.undo();
    else if (dice < 0.18 && s.history.canRedo) s.redo();
    else if (opts.deletes && dice < 0.3) {
      // どこかの手を消す (続きごと。ほかに出る局面があれば全部作り直す)
      const nodes: number[] = [];
      for (let n = 1; n < s.view.size; n++) if (s.view.kind[n] !== NODE_GONE && s.layout.col[n] >= 0) nodes.push(n);
      if (nodes.length) {
        const e = s.edgeOf(nodes[pick(nodes.length)]);
        if (e) {
          // 数えずに消したときに消える局面 (定跡を直接書き換えて、すぐ戻す)
          const orphansOf = (c: DeleteMove) => [...(c as unknown as { orphans: number[] }).orphans].sort((a, b) => a - b);
          const plain = new DeleteMove(e.parent, e.usi);
          plain.apply(s.book);
          const want = orphansOf(plain);
          plain.revert(s.book);
          // 全体を辿って数えても、手の先だけを調べて済ませても (ツリーに出ている手の元は辿れる)、同じ数
          expect({ note, lost: s.book.unreachableIfRemoved(e.parent, e.index) }).toEqual({ note, lost: lostByCounting(s.book, e.parent, e.index) });
          const lost = s.book.unreachableIfRemoved(e.parent, e.index, { sourceReachable: true });
          expect({ note, lost }).toEqual({ note, lost: lostByCounting(s.book, e.parent, e.index) });
          // 数えた結果を使い回して消しても、消える局面は同じ
          const command = new DeleteMove(e.parent, e.usi);
          s.run(command);
          expect({ note, orphans: orphansOf(command) }).toEqual({ note, orphans: want });
          expect({ note, count: want.length }).toEqual({ note, count: lost });
        }
      }
    } else if (opts.comments && dice < 0.26) {
      // どこかの本体のコメントを書き換える (割り込みの列数が変わる)
      const bodies: number[] = [];
      for (let n = 0; n < s.view.size; n++) if (s.view.kind[n] === NODE_BODY) bodies.push(n);
      s.goToNode(bodies[pick(bodies.length)]);
      s.setComment(COMMENTS[pick(COMMENTS.length)]);
    } else if (opts.collapse && dice < 0.24) {
      // どこかの、子のある本体を畳む・開く
      const bodies: number[] = [];
      for (let n = 1; n < s.view.size; n++) if (s.view.kind[n] === NODE_BODY && s.links.firstChild[n] >= 0) bodies.push(n);
      if (bodies.length) s.toggleCollapse(s.view.state[bodies[pick(bodies.length)]]);
    } else {
      // どこかの本体から、手を 1 つ指す (少ない候補から選ぶので、同じ局面への合流や、既にある手もよく出る)
      const bodies: number[] = [];
      for (let n = 0; n < s.view.size; n++) if (s.view.kind[n] === NODE_BODY) bodies.push(n);
      // 新しい変化ばかりにならないよう、半分は最後に足したあたりから続ける
      s.goToNode(random() < 0.5 ? bodies[bodies.length - 1 - pick(Math.min(3, bodies.length))] : bodies[pick(bodies.length)]);
      const moves = legalMoves(s.sfen());
      if (moves.length) s.play(moves[pick(Math.min(4, moves.length))]);
    }
    expectSameAsFull(s, note);
    if (opts.deletes) expectSameAsFresh(s, note);
  }
  return s;
}

/** 試す種の数 (LAYOUT_SEEDS=300 などで、もっと長く確かめられる) */
const SEEDS = Number(process.env.LAYOUT_SEEDS ?? 12);

describe("手を足す・外すたびの配置の直し方は、全部を配置し直したときと同じ", () => {
  it("手を足す・元に戻す・やり直す", () => {
    let resumed = 0;
    let extended = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const s = randomEdits(seed, 160, { collapse: false });
      resumed += s.stats.layoutResumed;
      extended += s.stats.layoutExtended;
      // 全部を配置し直すのは、開いたときと、配列が足りなくなって広げるとき (ノードが 1.25 倍に増えるごと) だけ
      expect(s.stats.layoutFull).toBeLessThan(12);
    }
    // 変わる所だけ直す道を、実際に通っている
    expect(resumed).toBeGreaterThan(300);
    expect(extended).toBeGreaterThan(20);
  });

  it("畳んだ局面がある", () => {
    let resumed = 0;
    for (let seed = 1001; seed <= 1000 + SEEDS; seed++) resumed += randomEdits(seed, 160, { collapse: true }).stats.layoutResumed;
    expect(resumed).toBeGreaterThan(300);
  });

  it("コメントの割り込みがある (右の列の行を確保する)", () => {
    let resumed = 0;
    let commented = 0;
    let extended = 0;
    for (let seed = 2001; seed <= 2000 + SEEDS; seed++) {
      const s = randomEdits(seed, 160, { collapse: false, comments: true });
      resumed += s.stats.layoutResumed;
      extended += s.stats.layoutExtended;
      commented += (s as unknown as { commentCols: Map<number, number> }).commentCols.size;
    }
    // コメントがあっても、変わる所だけ直す道を通っている
    expect(commented).toBeGreaterThan(0);
    expect(resumed).toBeGreaterThan(300);
    // 葉に子を足すだけの道 (その場で直す) も、コメントがあっても通っている
    expect(extended).toBeGreaterThan(100);
  });

  it("コメントの割り込みと畳んだ局面がある", () => {
    let resumed = 0;
    for (let seed = 3001; seed <= 3000 + SEEDS; seed++) resumed += randomEdits(seed, 160, { collapse: true, comments: true }).stats.layoutResumed;
    expect(resumed).toBeGreaterThan(300);
  });

  it("手を消す・元に戻す・やり直す (続きごと外す。開き直したときと同じ)", () => {
    let removed = 0;
    let restored = 0;
    let rebuilds = 0;
    let resumed = 0;
    let full = 0;
    let local = 0;
    let traversed = 0;
    for (let seed = 4001; seed <= 4000 + SEEDS; seed++) {
      const s = randomEdits(seed, 160, { collapse: false, deletes: true });
      local += s.book.removalStats.local;
      traversed += s.book.removalStats.full;
      removed += s.stats.removed;
      restored += s.stats.restored;
      rebuilds += s.stats.rebuilds;
      resumed += s.stats.layoutResumed;
      full += s.stats.layoutFull;
    }
    // 消す・戻すときの配置も、ほとんどは変わった所から後ろだけやり直している
    // 消す・戻すも、多くは全部作り直さずに済んでいる (開いたときの 1 回は数に入る)
    expect(removed).toBeGreaterThan(100);
    expect(restored).toBeGreaterThan(20);
    expect(removed + restored).toBeGreaterThan(rebuilds);
    expect(resumed).toBeGreaterThan(full * 5);
    // 消す前の調べは、手の先だけで済むことが多い。済まずに全体を辿ることもある
    // (全体を辿った回数には、比べるために呼んだ分 = 調べた回数の半分が入っている)
    expect(local).toBeGreaterThan(50);
    expect(traversed - (local + traversed) / 2).toBeGreaterThan(0);
  });

  it("手を消す・コメントの割り込み・畳んだ局面が混ざる", () => {
    for (let seed = 5001; seed <= 5000 + SEEDS; seed++) randomEdits(seed, 160, { collapse: true, comments: true, deletes: true });
  });

  it("あとから短い手順で同じ局面に着くと警告が出る。数え直さずに直しても同じ", () => {
    // 玉を三角に動かして 8 手かけた局面と、2 手で着く同じ局面 (7g7f 3c3d)
    const long = ["5i4h", "3c3d", "4h5h", "5a4b", "5h5i", "4b5b", "7g7f", "5b5a"];
    const s = new Session(Book.create(), "test.sbk");
    for (const m of long) s.play(m);
    expect(s.warnings).toEqual([]);
    s.goToMoves([]);
    s.play("7g7f");
    const before = s.warnings;
    // 合流でない手を足しても、警告の配列は同じもののまま (サイドパネルは一覧を作り直さない)
    expect(s.warnings).toBe(before);
    s.play("3c3d");
    expect(s.view.kind[s.view.size - 1]).toBe(NODE_MERGE);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatchObject({ bodyDepth: 8, preferredDepth: 2, preferredNode: s.view.size - 1 });
    expectSameAsFull(s, "足した");
    s.undo();
    expect(s.warnings).toEqual([]);
    expectSameAsFull(s, "元に戻した");
    s.redo();
    expect(s.warnings).toHaveLength(1);
    expectSameAsFull(s, "やり直した");
    // ここまで全部作り直していない (開いたときの 1 回だけ)
    expect(s.stats.rebuilds).toBe(1);
  });
});
