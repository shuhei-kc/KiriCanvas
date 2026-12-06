import { describe, expect, it } from "vitest";
import { Book } from "../src/core/book/book";
import { AddLine, AddMove, DeleteMove, History } from "../src/core/book/commands";
import { TreeCursor, treeLinks } from "../src/core/book/cursor";
import { unfold } from "../src/core/book/unfold";
import { extendLeaf, inlineComment, layoutTree, resumeLayout, textUnits } from "../src/core/layout/treeLayout";
import { decidePromotion } from "../src/core/shogi/promotion";

function tree(...lines: string[][]) {
  const book = Book.create();
  const history = new History(book);
  const root = book.roots[0];
  for (const l of lines) history.run(new AddLine(root, l));
  const view = unfold(book, root);
  const links = treeLinks(view);
  return { book, history, root, view, links };
}

const label = (book: Book, view: ReturnType<typeof unfold>, i: number) =>
  i === 0 ? "root" : book.usiOf(view.state[view.parent[i]], view.moveIndex[i]);

/**
 * 旧版の配置計算を、そのままの手順で書いたもの (比べるためだけに使う)。
 * コメントのあるノードには、列数ぶんの仮のノードの連なりを第 1 子として足してから並べる:
 * 葉は自分の列の次の空き行、親は第 1 子と同じ行で、第 1 子を置いた後に 1 回だけ自分の列を子の列まで引き上げる。
 */
function oldLayoutRows(
  view: { size: number },
  links: { firstChild: Int32Array; nextSibling: Int32Array },
  commentColumns: Uint8Array,
): Int32Array {
  const next: number[] = [];
  const get = (level: number) => next[level] ?? 0;
  const row = new Int32Array(view.size).fill(-1);
  // 仮のノードの連なり (深さ d = 1..k)。葉 (d = k) の行を返す
  const virtual = (level: number, d: number, k: number): number => {
    if (d === k) {
      const r = get(level);
      next[level] = r + 1;
      return r;
    }
    next[level + 1] = Math.max(get(level + 1), get(level));
    const r = virtual(level + 1, d + 1, k);
    next[level] = Math.max(get(level), get(level + 1));
    return r;
  };
  const place = (node: number, level: number): void => {
    const k = commentColumns[node];
    if (k === 0 && links.firstChild[node] < 0) {
      row[node] = get(level);
      next[level] = row[node] + 1;
      return;
    }
    let decided = false;
    if (k > 0) {
      next[level + 1] = Math.max(get(level + 1), get(level));
      row[node] = virtual(level + 1, 1, k);
      next[level] = Math.max(get(level), get(level + 1));
      decided = true;
    }
    for (let ch = links.firstChild[node]; ch >= 0; ch = links.nextSibling[ch]) {
      next[level + 1] = Math.max(get(level + 1), get(level));
      place(ch, level + 1);
      if (!decided) {
        row[node] = row[ch];
        next[level] = Math.max(get(level), get(level + 1));
        decided = true;
      }
    }
  };
  place(0, 0);
  return row;
}

/** 行の決まりを、そのまま再帰で書いたもの (layoutTree と比べるためだけに使う)。コメントのノードは、続きの 1 行上へ寄せる */
function referenceRows(
  view: { size: number },
  links: { firstChild: Int32Array; nextSibling: Int32Array },
  commentColumns: Uint8Array,
): Int32Array {
  const next: number[] = [];
  const get = (level: number) => next[level] ?? 0;
  const row = new Int32Array(view.size).fill(-1);
  const place = (node: number, level: number): void => {
    const k = commentColumns[node];
    const first = links.firstChild[node];
    if (k > 0) {
      // 仮の行: コメントの幅の列がどれも空いている行。その行まで確保する
      let r = 0;
      for (let l = level; l <= level + k; l++) r = Math.max(r, get(l));
      for (let l = level; l <= level + k; l++) next[l] = r + 1;
      row[node] = r;
    } else if (first < 0) {
      row[node] = get(level);
      next[level] = row[node] + 1;
      return;
    }
    for (let ch = first; ch >= 0; ch = links.nextSibling[ch]) {
      next[level + 1] = Math.max(get(level + 1), get(level));
      place(ch, level + 1);
      if (ch !== first) continue;
      if (k > 0) {
        // 続きの 1 行上へ寄せ、コメントの幅の列をそのすぐ下まで確保し直す
        row[node] = row[ch] - 1;
        for (let l = level; l <= level + k; l++) next[l] = Math.max(get(l), row[node] + 1);
      } else {
        row[node] = row[ch];
        next[level] = Math.max(get(level), get(level + 1));
      }
    }
  };
  place(0, 0);
  return row;
}

/** 重なったマスの数 (ノードのマスと、コメントが右に使うマス) */
function overlaps(view: { size: number; depth: Int32Array }, row: Int32Array, commentColumns: Uint8Array): number {
  const used = new Set<string>();
  let count = 0;
  for (let i = 0; i < view.size; i++) {
    for (let l = 0; l <= commentColumns[i]; l++) {
      const key = `${view.depth[i] + l},${row[i]}`;
      if (used.has(key)) count++;
      used.add(key);
    }
  }
  return count;
}

/** でたらめな木 (配列だけ)。straight % の割合で直前のノードに続け、残りは少し前のノードから分岐する */
function randomTree(seed: number, n: number, straight: number) {
  let x = seed | 0 || 1;
  const rnd = (m: number) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % m;
  };
  const parent = new Int32Array(n).fill(-1);
  const depth = new Int32Array(n);
  for (let i = 1; i < n; i++) {
    parent[i] = rnd(100) < straight ? i - 1 : Math.max(0, i - 1 - rnd(40));
    depth[i] = depth[parent[i]] + 1;
  }
  const firstChild = new Int32Array(n).fill(-1);
  const lastChild = new Int32Array(n).fill(-1);
  const nextSibling = new Int32Array(n).fill(-1);
  for (let i = 1; i < n; i++) {
    const p = parent[i];
    if (firstChild[p] < 0) firstChild[p] = i;
    else nextSibling[lastChild[p]] = i;
    lastChild[p] = i;
  }
  const state = Int32Array.from({ length: n }, (_, i) => i);
  const view = { root: 0, size: n, state, parent, moveIndex: new Int32Array(n), depth, kind: new Uint8Array(n), bodyNode: state, fallback: 0, fallbackStates: [] as number[] };
  return { view, firstChild, nextSibling, rnd };
}

/** 途中からのやり直しを試す木の数 (LAYOUT_TREES=2000 などで、もっと長く確かめられる) */
const TREE_TRIALS = Number(process.env.LAYOUT_TREES ?? 60);

describe("ツリーの配置", () => {
  it("親は第 1 子と同じ行、列ごとに次の空き行へ詰める (旧版と同じ)", () => {
    const { book, view, links } = tree(["7g7f", "3c3d", "2g2f"], ["7g7f", "8c8d"], ["2g2f"]);
    const lay = layoutTree(view, links.firstChild, links.nextSibling);
    const key = (i: number): string => (i === 0 ? "" : `${key(view.parent[i])} ${label(book, view, i)}`.trim());
    const pos = Object.fromEntries([...Array(view.size).keys()].map((i) => [key(i) || "root", [lay.col[i], lay.row[i]]]));
    expect(pos).toEqual({
      root: [0, 0],
      "7g7f": [1, 0],
      "7g7f 3c3d": [2, 0],
      "7g7f 3c3d 2g2f": [3, 0],
      "7g7f 8c8d": [2, 1],
      // 1 列目は 7g7f の次の行。2 列目の 8c8d と同じ行だが列が違うので重ならない
      "2g2f": [1, 1],
    });
    expect(lay.rows).toBe(2);
    expect([...lay.byColumn[2]].map((i) => lay.row[i])).toEqual([0, 1]);
  });

  it("折りたたんだ局面の子は並べない", () => {
    const { book, view, links } = tree(["7g7f", "3c3d"], ["2g2f"]);
    const s1 = book.nextOf(book.roots[0], 0);
    const lay = layoutTree(view, links.firstChild, links.nextSibling, { isCollapsed: (s) => s === s1 });
    const n1 = view.bodyNode[s1];
    expect(lay.folded[n1]).toBe(1);
    expect([...lay.col].filter((c) => c >= 0)).toHaveLength(3);
  });

  it("割り込みコメントの分だけ右の列を空ける", () => {
    const { book, view, links } = tree(["7g7f", "3c3d", "2g2f"], ["7g7f", "8c8d"]);
    const s1 = book.nextOf(book.roots[0], 0);
    const n1 = view.bodyNode[s1];
    const lay = layoutTree(view, links.firstChild, links.nextSibling, { commentColumns: Uint8Array.from({ length: view.size }, (_, i) => (i === n1 ? 2 : 0)) });
    expect(lay.row[n1]).toBe(0);
    // 子 (3c3d, 8c8d) はコメントの行の下から
    const kids = [...Array(view.size).keys()].filter((i) => view.parent[i] === n1);
    expect(kids.map((i) => lay.row[i])).toEqual([1, 2]);
  });

  it("割り込みコメントのノードは、続きが下へ押されても、その 1 行上に置く", () => {
    // 0 root ─ 1 ─ 2 ─ 3 ─ 4 ─ 5        (0 行目。5 列目は 5・6・7 で 0〜2 行目まで埋まる)
    //        │               ├ 6
    //        │               └ 7
    //        ├ 8 [コメント 1 列] ─ 9 ─ 10 ─ 11 ─ 12   (8 は 1 行目。続きは 5 列目が埋まっているので 3 行目)
    //        └ 13                                      (8 の弟)
    const parent = Int32Array.from([-1, 0, 1, 2, 3, 4, 4, 4, 0, 8, 9, 10, 11, 0]);
    const n = parent.length;
    const depth = new Int32Array(n);
    const firstChild = new Int32Array(n).fill(-1);
    const lastChild = new Int32Array(n).fill(-1);
    const nextSibling = new Int32Array(n).fill(-1);
    for (let i = 1; i < n; i++) {
      const p = parent[i];
      depth[i] = depth[p] + 1;
      if (firstChild[p] < 0) firstChild[p] = i;
      else nextSibling[lastChild[p]] = i;
      lastChild[p] = i;
    }
    const state = Int32Array.from({ length: n }, (_, i) => i);
    const view = { root: 0, size: n, state, parent, moveIndex: new Int32Array(n), depth, kind: new Uint8Array(n), bodyNode: state, fallback: 0, fallbackStates: [] };
    const cc = Uint8Array.from({ length: n }, (_, i) => (i === 8 ? 1 : 0));
    const lay = layoutTree(view, firstChild, nextSibling, { commentColumns: cc });
    const rows = [...lay.row.subarray(0, n)];
    expect(rows).toEqual([...referenceRows(view, { firstChild, nextSibling }, cc)]);
    // 続きは 5 列目が埋まっているので 3 行目まで押される。コメントのノードは、その 1 行上の 2 行目 (積んだときの仮の行は 1 行目)
    expect([rows[8], rows[9], rows[12]]).toEqual([2, 3, 3]);
    // 弟は、コメントのノードのすぐ下
    expect(rows[13]).toBe(3);
    expect(overlaps(view, lay.row, cc)).toBe(0);
  });

  it("コメントが無ければ、旧版と同じ行になる", () => {
    for (let trial = 0; trial < 20; trial++) {
      const t = randomTree(1000 + trial, 40 + trial * 20, 70);
      const none = new Uint8Array(t.view.size);
      const lay = layoutTree(t.view, t.firstChild, t.nextSibling);
      expect({ trial, rows: [...lay.row.subarray(0, t.view.size)] }).toEqual({ trial, rows: [...oldLayoutRows(t.view, t, none)] });
    }
  });

  it("でたらめな木とコメントで: 決まりどおりの行になり、重ならず、コメントのノードは続きのちょうど 1 行上", () => {
    let steps = 0;
    for (let trial = 0; trial < 60; trial++) {
      const t = randomTree(2000 + trial, 40 + ((trial * 37) % 400), 60 + (trial % 4) * 10);
      const n = t.view.size;
      const cc = Uint8Array.from({ length: n }, () => (t.rnd(100) < trial ? 1 + t.rnd(4) : 0));
      const lay = layoutTree(t.view, t.firstChild, t.nextSibling, { commentColumns: cc });
      expect({ trial, rows: [...lay.row.subarray(0, n)] }).toEqual({ trial, rows: [...referenceRows(t.view, t, cc)] });
      expect({ trial, overlaps: overlaps(t.view, lay.row, cc) }).toEqual({ trial, overlaps: 0 });
      for (let i = 0; i < n; i++) {
        if (cc[i] && t.firstChild[i] >= 0) {
          expect({ trial, i, step: lay.row[t.firstChild[i]] - lay.row[i] }).toEqual({ trial, i, step: 1 });
          steps++;
        }
      }
    }
    expect(steps).toBeGreaterThan(500);
  });

  it("手順の長い木 (続きが大きく押される形) で、途中からやり直した配置が、全部を配置したものと同じ", () => {
    let resumedInsert = 0;
    let resumedRemove = 0;
    let extended = 0;
    let pendingOnPath = 0;
    for (let trial = 0; trial < TREE_TRIALS; trial++) {
      // 9 割は直前のノードに続ける: 深い手順が何本も並び、右の列ほど下まで埋まる (コメントのノードの続きが何行も押される)
      const t = randomTree(3000 + trial, 60 + ((trial * 53) % 340), 90);
      const { view, firstChild, nextSibling } = t;
      const n = view.size;
      const rate = [0, 5, 15, 40][trial % 4];
      const cc = Uint8Array.from({ length: n }, () => (t.rnd(100) < rate ? 1 + t.rnd(4) : 0));
      const opts = rate ? { commentColumns: cc } : {};
      const full = () => layoutTree(view, firstChild, nextSibling, opts);
      const same = (got: ReturnType<typeof layoutTree>, note: string) => {
        const want = full();
        expect({ note, columns: got.columns, rows: got.rows }).toEqual({ note, columns: want.columns, rows: want.rows });
        expect({ note, cells: [...got.col.subarray(0, n)].map((c, i) => `${c},${got.row[i]}`) }).toEqual({
          note,
          cells: [...want.col.subarray(0, n)].map((c, i) => `${c},${want.row[i]}`),
        });
        expect({ note, byColumn: got.byColumn.map((l) => [...l]) }).toEqual({ note, byColumn: want.byColumn.map((l) => [...l]) });
      };
      for (let op = 0; op < 12; op++) {
        const x = 1 + t.rnd(n - 1);
        const p = view.parent[x];
        let prev = -1;
        for (let ch = firstChild[p]; ch !== x; ch = nextSibling[ch]) prev = ch;
        const next = nextSibling[x];
        const below: number[] = [];
        for (const stack = [x]; stack.length; ) {
          const i = stack.pop()!;
          below.push(i);
          for (let ch = firstChild[i]; ch >= 0; ch = nextSibling[ch]) stack.push(ch);
        }
        const unlink = () => (prev < 0 ? (firstChild[p] = next) : (nextSibling[prev] = next));
        const relink = () => (prev < 0 ? (firstChild[p] = x) : (nextSibling[prev] = x));
        const note = `trial ${trial} op ${op} node ${x}`;
        // 変わった所への道筋に、続きをまだ置き終えていないコメントのノードがあるか (仮の行から戻す道を通る)
        for (let a = p, child = x; a >= 0; child = a, a = view.parent[a]) {
          if (cc[a] && (a === p ? prev < 0 : firstChild[a] === child)) pendingOnPath++;
        }

        // 手 (とその続き) を足す: 外して配置 → 戻して、途中からやり直す
        unlink();
        const before = full();
        relink();
        const inserted = resumeLayout(before, view, firstChild, nextSibling, { parent: p, prev, resume: x, inserted: x }, opts);
        if (inserted) {
          resumedInsert++;
          same(inserted, `${note} 足す`);
        }

        // 手 (とその続き) を外す
        const base = full();
        unlink();
        const removed = resumeLayout(base, view, firstChild, nextSibling, { parent: p, prev, resume: next, removed: below }, opts);
        if (removed) {
          resumedRemove++;
          same(removed, `${note} 外す`);
        }
        relink();

        // 葉に最初の子を足す近道
        if (prev < 0 && next < 0 && firstChild[x] < 0 && !cc[x] && !cc[p]) {
          unlink();
          const leaf = full();
          relink();
          const grown = extendLeaf(leaf, view, x, p);
          if (grown) {
            extended++;
            same(grown, `${note} 葉に足す`);
          }
        }
      }
    }
    // どの道も、実際に通っている
    expect(resumedInsert).toBeGreaterThan(TREE_TRIALS * 6);
    expect(resumedRemove).toBeGreaterThan(TREE_TRIALS * 6);
    expect(extended).toBeGreaterThan(TREE_TRIALS / 4);
    expect(pendingOnPath).toBeGreaterThan(TREE_TRIALS);
  });

  it("畳んである葉に子を足すときは、途中からやり直さない (全部を配置すると子は隠れる)", () => {
    // 0 ─ 1 (葉。畳んである) と 0 ─ 2。1 に子 3 を足す
    const parent = Int32Array.from([-1, 0, 0, 1]);
    const depth = Int32Array.from([0, 1, 1, 2]);
    const state = Int32Array.from([0, 1, 2, 3]);
    const view = { root: 0, size: 3, state, parent, moveIndex: new Int32Array(4), depth, kind: new Uint8Array(4), bodyNode: state, fallback: 0, fallbackStates: [] as number[] };
    const firstChild = Int32Array.from([1, -1, -1, -1]);
    const nextSibling = Int32Array.from([-1, 2, -1, -1]);
    const opts = { isCollapsed: (s: number) => s === 1 };
    const before = layoutTree(view, firstChild, nextSibling, opts);
    expect(before.folded[1]).toBe(0);
    view.size = 4;
    firstChild[1] = 3;
    expect(resumeLayout(before, view, firstChild, nextSibling, { parent: 1, prev: -1, resume: 3, inserted: 3 }, opts)).toBeNull();
    const full = layoutTree(view, firstChild, nextSibling, opts, before);
    expect([full.folded[1], full.col[3]]).toEqual([1, -1]);
    // 畳んでいなければ、途中からやり直せる
    const open = layoutTree(view, Int32Array.from([1, -1, -1, -1]), nextSibling, {});
    expect(resumeLayout(open, view, firstChild, nextSibling, { parent: 1, prev: -1, resume: 3, inserted: 3 }, {})).not.toBeNull();
  });

  it("割り込みコメントは **強調** の部分だけ", () => {
    expect(inlineComment("角換わり\n**本線**の変化\n**要研究**")).toBe("本線 / 要研究");
    expect(inlineComment("強調なし")).toBe("");
    expect(textUnits("７六歩ab")).toBe(8);
  });
});

describe("成・不成", () => {
  const base = { canPromote: true, canStay: true, explicitStay: false, bookHasPromote: false, bookHasStay: false };
  it("表のとおりに決める", () => {
    expect(decidePromotion(base)).toBe(true);
    expect(decidePromotion({ ...base, explicitStay: true })).toBe(false);
    expect(decidePromotion({ ...base, bookHasStay: true })).toBe(false);
    expect(decidePromotion({ ...base, bookHasPromote: true, bookHasStay: true })).toBe(true);
    expect(decidePromotion({ ...base, canStay: false, explicitStay: true })).toBe(true);
    expect(decidePromotion({ ...base, canPromote: false })).toBe(false);
    expect(decidePromotion({ ...base, canPromote: false, canStay: false })).toBeNull();
  });
});

describe("削除の確認と手順の辿り直し", () => {
  it("消える局面の数を数える (別の手順から辿れれば 0)", () => {
    const { book, history, root } = tree(["7g7f", "3c3d", "2g2f"], ["2g2f", "3c3d", "7g7f"]);
    const q = book.findStateBySfen("lnsgkgsnl/1r5b1/pppppp1pp/6p2/9/2P4P1/PP1PPPP1P/1B5R1/LNSGKGSNL w -");
    history.run(new AddMove(q, "8c8d"));
    const s1 = book.nextOf(root, book.findMove(root, "7g7f"));
    // ▲７六歩 を消すと 7g7f と 3c3d の 2 局面が辿れなくなる (合流局面は ▲２六歩 側から辿れる)
    expect(book.unreachableIfRemoved(root, book.findMove(root, "7g7f"))).toBe(2);
    expect(book.unreachableIfRemoved(q, 0)).toBe(1);
    const s2 = book.nextOf(s1, 0);
    expect(book.unreachableIfRemoved(s2, 0)).toBe(0);
  });

  it("編集後に手順を辿り直す", () => {
    const { book, history, root } = tree(["7g7f", "3c3d", "2g2f"], ["2g2f", "3c3d", "7g7f"]);
    let view = unfold(book, root);
    const cursor = new TreeCursor(book, view);
    cursor.follow(["2g2f", "3c3d", "7g7f"]);
    expect(cursor.path).toEqual(["2g2f", "3c3d", "7g7f"]);
    expect(cursor.arrival).toBeGreaterThan(0); // 最後は合流なので本体へ移った
    history.run(new DeleteMove(book.nextOf(root, book.findMove(root, "7g7f")), "3c3d"));
    view = unfold(book, root);
    const again = new TreeCursor(book, view);
    expect(again.follow(["2g2f", "3c3d", "7g7f"])).toBe(3);
    expect(again.arrival).toBe(-1); // 合流がなくなり、ここが本体
  });
});
