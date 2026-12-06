// 局面グラフをツリーとして見せるための展開。
// 各局面の子は「本体」の 1 か所だけに並べ、ほかの出現は合流スタブにする。
//
// 本体の位置は定跡のデータとして持つ (Book.bodyParent: 局面 → 本体の親局面。1 局面に 1 つの「指定」)。
// 読み込んだファイルが決めていた位置を使い、勝手に動かさない。
// 方針 (最も短い / 最も長い出現に合わせる) と違う本体は警告として出し、ユーザーが移す。
//
// ツリーは開始局面ごとに作る。指定がそのツリーで使えない局面 (指定の枝が無い・指定の親がその開始局面から
// 辿れない・指定どおりに置くと循環する) だけ、そのツリーでの方針どおりの出現を本体にする。展開では指定を書き換えない。
// 手を消して使えなくなる指定は、消すコマンド (DeleteMove) が方針どおりの出現に書き換えるので、ふつうの編集では残らない。

import type { Book } from "./book";

/** 本体をどの出現に合わせるか。shortest = 最も短い手順の出現 (既定)、longest = 最も長い手順の出現 */
export type BodyRule = "shortest" | "longest";

export const NODE_BODY = 0;
export const NODE_MERGE = 1;
export const NODE_LOOP = 2;
export const NODE_TERMINAL = 3;
/**
 * 手を消して表示から外したノード (増分で直したときだけ。全部作り直すと無くなる)。
 * つながり (TreeLinks) からは外れていて、配置にも出ない。番号を詰めないのは、ほかの配列の番号を振り直さずに済ませるため
 */
export const NODE_GONE = 4;

export interface TreeView {
  root: number;
  size: number;
  /** 表示ノード i の局面 (NODE_TERMINAL は -1) */
  state: Int32Array;
  /** 親ノード (ルートは -1) */
  parent: Int32Array;
  /** 親局面の何番目の指し手で入ったか */
  moveIndex: Int32Array;
  depth: Int32Array;
  kind: Uint8Array;
  /** 局面 → 本体ノード (-1 = 表示されない) */
  bodyNode: Int32Array;
  /**
   * 本体の指定がこのツリーで使えず、方針どおりの出現を本体にした局面の数。
   * 0 なら本体はすべて指定どおりで、手を足したり候補の並びを変えたりしても本体は動かない (増分更新してよい)。
   */
  fallback: number;
  /** その局面 (本体の指定が使えなかった局面) */
  fallbackStates: number[];
}

/**
 * 方針どおりの本体 (局面 → 親局面、-1 = ルートか辿れない)。
 * shortest: 幅優先で最初に見つけた枝 (同手数なら候補順で上のもの)。
 * longest: 循環 (祖先に戻る手) を除いた最長路。同じ長さなら候補順で上のもの。
 * ルートが複数あるときは、ルートの順に辿る (先のルートから辿れる局面は、先のルートの側で決まる。
 * 先のルートから辿れる別のルートにも親が付く)。
 */
export function computeBodies(book: Book, roots: readonly number[], rule: BodyRule): Int32Array {
  const n = book.stateCount;
  const body = new Int32Array(n).fill(-1);
  const seen = new Uint8Array(n);
  if (rule === "shortest") {
    // ルートごとに順に幅優先 (先のルートから辿れる局面は、先のルートからの最短で決まる)
    for (const r of roots) {
      if (r >= n || seen[r]) continue;
      seen[r] = 1;
      let queue: number[] = [r];
      while (queue.length) {
        const next: number[] = [];
        for (const s of queue) {
          const m = book.moveCount(s);
          for (let i = 0; i < m; i++) {
            const t = book.nextOf(s, i);
            if (t < 0 || seen[t]) continue;
            seen[t] = 1;
            body[t] = s;
            next.push(t);
          }
        }
        queue = next;
      }
    }
    return body;
  }
  for (const root of roots) {
    if (root >= n || seen[root]) continue;
    // 深さ優先の帰りがけ順 → 逆順がトポロジカル順。行き先が先に完了していない辺は循環として除く
    const order: number[] = [];
    const stack = [root];
    const iter = [0];
    seen[root] = 1;
    while (stack.length) {
      const top = stack.length - 1;
      const s = stack[top];
      const i = iter[top];
      if (i < book.moveCount(s)) {
        iter[top] = i + 1;
        const t = book.nextOf(s, i);
        if (t >= 0 && !seen[t]) {
          seen[t] = 1;
          stack.push(t);
          iter.push(0);
        }
      } else {
        order.push(s);
        stack.pop();
        iter.pop();
      }
    }
    const rank = new Map<number, number>();
    for (let j = 0; j < order.length; j++) rank.set(order[j], j);
    const dist = new Map<number, number>([[root, 0]]);
    for (let j = order.length - 1; j >= 0; j--) {
      const s = order[j];
      const ds = dist.get(s);
      if (ds === undefined) continue;
      const m = book.moveCount(s);
      for (let i = 0; i < m; i++) {
        const t = book.nextOf(s, i);
        const rt = t >= 0 ? rank.get(t) : undefined;
        if (rt === undefined || rt >= j) continue; // 循環
        if (ds + 1 > (dist.get(t) ?? -1)) {
          dist.set(t, ds + 1);
          body[t] = s;
        }
      }
    }
  }
  return body;
}

/**
 * 本体の親の指定を辿るだけで root に着くか (どの枝も残っている) を、必要になった局面だけ調べる。着けば指定の親、着かなければ -1。
 * 結果は覚えておくので、全体で局面数に比例する手間で済む。
 * 着かない局面でも、指定そのものは使えることがある (親が方針どおりの出現に置かれる場合)。それは resolveBodies が決める。
 */
function pinChecker(book: Book, root: number, wanted: Int32Array): (t: number) => number {
  const n = book.stateCount;
  const ok = new Uint8Array(n); // 0 未判定, 1 使える, 2 使えない, 3 調べている途中
  ok[root] = 1;
  const chain: number[] = [];
  return (t: number): number => {
    if (t === root) return -1;
    if (!ok[t]) {
      chain.length = 0;
      let cur = t;
      let result: number;
      for (;;) {
        const st = ok[cur];
        if (st === 1 || st === 2) {
          result = st;
          break;
        }
        if (st === 3) {
          result = 2; // 指定が循環している
          break;
        }
        const p = cur < wanted.length ? wanted[cur] : -1;
        if (p < 0 || p >= n || !book.hasEdge(p, cur)) {
          result = 2;
          ok[cur] = 2;
          break;
        }
        ok[cur] = 3;
        chain.push(cur);
        cur = p;
      }
      for (const c of chain) ok[c] = result;
    }
    return ok[t] === 1 ? wanted[t] : -1;
  };
}

/**
 * 本体の指定に使えないものがあるときの、root のツリーでの本体の親 (局面 → 親局面。root と辿れない局面は -1)。
 *
 * - 指定が使える局面 (指定の枝があり、指定の親が root から辿れる) は指定どおり。
 * - 使えない局面は、このツリーでの方針どおりの出現 (computeBodies(book, [root], rule))。
 * - 指定どおりに置くと循環する (親を辿ると root に着かずに元の局面へ戻る) ときは、その輪の上の局面を方針どおりにする。
 *   方針どおりの親だけを辿れば必ず root に着くので、これを繰り返すと全体が root を根とする木になる。
 *
 * 結果は辿る順 (候補の並び) に依らない (方針どおりの出現が候補の並びで決まる所を除く)。
 * byRule[s] = 1 は、方針どおりにした局面。局面数に比例する手間がかかるので、使えない指定があったときだけ呼ぶ。
 */
export function resolveBodies(
  book: Book,
  root: number,
  wanted: Int32Array,
  rule: BodyRule,
): { parent: Int32Array; byRule: Uint8Array } {
  const n = book.stateCount;
  const byRuleParent = computeBodies(book, [root], rule);
  const parent = new Int32Array(n).fill(-1);
  const byRule = new Uint8Array(n);
  for (let s = 0; s < n; s++) {
    if (s === root || byRuleParent[s] < 0) continue; // root から辿れない
    const p = s < wanted.length ? wanted[s] : -1;
    if (p >= 0 && p < n && (p === root || byRuleParent[p] >= 0) && book.hasEdge(p, s)) parent[s] = p;
    else {
      parent[s] = byRuleParent[s];
      byRule[s] = 1;
    }
  }
  // 循環をほどく
  const mark = new Uint8Array(n); // 0 まだ, 1 いま辿っている, 2 root に着く
  mark[root] = 2;
  const chain: number[] = [];
  for (let s = 0; s < n; s++) {
    if (parent[s] < 0 || mark[s]) continue;
    for (;;) {
      chain.length = 0;
      let cur = s;
      while (mark[cur] === 0) {
        mark[cur] = 1;
        chain.push(cur);
        cur = parent[cur];
      }
      if (mark[cur] === 2) {
        for (const c of chain) mark[c] = 2;
        break;
      }
      // cur から先が輪。輪の上で指定どおりにしていた局面を、方針どおりにする
      let changed = false;
      for (let j = chain.lastIndexOf(cur); j < chain.length; j++) {
        const c = chain[j];
        if (byRule[c]) continue;
        byRule[c] = 1;
        parent[c] = byRuleParent[c];
        changed = true;
      }
      if (!changed) {
        // 方針どおりの親だけの輪は無いはず。念のため止める (展開の側で、最初に出会った出現を本体にする)
        for (const c of chain) {
          mark[c] = 2;
          parent[c] = -1;
        }
        break;
      }
      for (const c of chain) mark[c] = 0;
    }
  }
  return { parent, byRule };
}

const INITIAL_CAPACITY = 1024;

/**
 * 配列を広げるときの次の大きさ。小さいうちは倍、大きくなったら 1.25 倍
 * (100 万ノードの配列を倍々で取ると、使わない分だけで数十 MB になる)。
 */
export function nextCapacity(current: number, need: number): number {
  let cap = Math.max(INITIAL_CAPACITY, current);
  while (cap < need) cap = cap < 65536 ? cap * 2 : Math.ceil(cap * 1.25);
  return cap;
}

function growView(view: TreeView, need: number): void {
  if (need <= view.state.length) return;
  const cap = nextCapacity(view.state.length, need);
  const grow = <T extends Int32Array | Uint8Array>(a: T, make: (c: number) => T) => {
    const b = make(cap);
    b.set(a);
    return b;
  };
  view.state = grow(view.state, (c) => new Int32Array(c));
  view.parent = grow(view.parent, (c) => new Int32Array(c));
  view.moveIndex = grow(view.moveIndex, (c) => new Int32Array(c));
  view.depth = grow(view.depth, (c) => new Int32Array(c));
  view.kind = grow(view.kind, (c) => new Uint8Array(c));
}

/** 表示ノードを末尾に足す (増分更新でも使う)。 */
export function appendNode(view: TreeView, s: number, p: number, mi: number, k: number): number {
  growView(view, view.size + 1);
  const i = view.size++;
  view.state[i] = s;
  view.parent[i] = p;
  view.moveIndex[i] = mi;
  view.depth[i] = p >= 0 ? view.depth[p] + 1 : 0;
  view.kind[i] = k;
  return i;
}

/** 末尾の表示ノードを取り除く (appendNode の取り消し)。 */
export function popNode(view: TreeView): void {
  const i = --view.size;
  const s = view.state[i];
  if (s >= 0 && view.kind[i] === NODE_BODY && view.bodyNode[s] === i) view.bodyNode[s] = -1;
}

/** 局面数が増えたときに bodyNode を広げる。 */
export function ensureStates(view: TreeView, stateCount: number): void {
  if (view.bodyNode.length >= stateCount) return;
  const b = new Int32Array(nextCapacity(view.bodyNode.length, stateCount)).fill(-1);
  b.set(view.bodyNode);
  view.bodyNode = b;
}

/**
 * root から見たツリーを作る。本体は book.bodyParent (指定) に従う。
 * 指定がこのツリーで使えない局面 (枝が消えた・指定の親が root から辿れない・循環する・指定なし) は、
 * このツリーでの方針 (opts.rule。既定は book.rule) どおりの出現が本体 (resolveBodies)。
 * それも置けないとき (起きないはず) だけ、深さ優先で最初に出会った出現が本体。
 *
 * 指定がすべて使える間は、指定を辿るだけで済ませる。方針どおりの出現 (局面数に比例する手間) は、
 * 使えない指定に初めて出会ったときに 1 回だけ計算する。
 *
 * opts.reuse に前の表示を渡すと、その配列を使い回す (前の表示は使えなくなる)。
 * 大きな定跡で、作り直すたびに数十 MB を取り直さないように。
 */
export function unfold(
  book: Book,
  root: number,
  wanted: Int32Array = book.bodyParent,
  opts: { reuse?: TreeView; rule?: BodyRule } = {},
): TreeView {
  const n = book.stateCount;
  const pinOf = pinChecker(book, root, wanted);
  let resolved: { parent: Int32Array; byRule: Uint8Array } | null = null;
  const old = opts.reuse;
  // 表示ノードは局面の数より少し多い (合流・循環の分)。はじめからその見当で取る
  const cap = Math.max(INITIAL_CAPACITY, Math.ceil(n * 1.125) + 1024);
  const view: TreeView = {
    root,
    size: 0,
    state: old?.state ?? new Int32Array(cap),
    parent: old?.parent ?? new Int32Array(cap),
    moveIndex: old?.moveIndex ?? new Int32Array(cap),
    depth: old?.depth ?? new Int32Array(cap),
    kind: old?.kind ?? new Uint8Array(cap),
    bodyNode: old && old.bodyNode.length >= n ? old.bodyNode.fill(-1) : new Int32Array(n).fill(-1),
    fallback: 0,
    fallbackStates: [],
  };
  if (old) old.size = 0;
  const onPath = new Uint8Array(n);
  const rootNode = appendNode(view, root, -1, -1, NODE_BODY);
  view.bodyNode[root] = rootNode;
  onPath[root] = 1;
  const stackNode: number[] = [rootNode];
  const stackIter: number[] = [0];
  while (stackNode.length) {
    const top = stackNode.length - 1;
    const node = stackNode[top];
    const s = view.state[node];
    const i = stackIter[top];
    if (i >= book.moveCount(s)) {
      onPath[s] = 0;
      stackNode.pop();
      stackIter.pop();
      continue;
    }
    stackIter[top] = i + 1;
    const t = book.nextOf(s, i);
    if (t < 0) {
      appendNode(view, -1, node, i, NODE_TERMINAL);
      continue;
    }
    if (onPath[t]) {
      appendNode(view, t, node, i, NODE_LOOP);
      continue;
    }
    // 同じ局面から別の手で同じ局面には行けないので、本体の枝は親局面だけで決まる
    let isBody = false;
    if (view.bodyNode[t] < 0) {
      // 指定を root まで辿れる局面は、指定どおり (resolveBodies でも同じ結果になる)
      let pin = resolved ? resolved.parent[t] : pinOf(t);
      let byRule = resolved ? resolved.byRule[t] === 1 : false;
      if (pin < 0 && !resolved) {
        resolved = resolveBodies(book, root, wanted, opts.rule ?? book.rule);
        pin = resolved.parent[t];
        byRule = resolved.byRule[t] === 1;
      }
      isBody = pin === s || pin < 0;
      if (isBody && (byRule || pin < 0)) {
        view.fallback++;
        view.fallbackStates.push(t);
      }
    }
    if (isBody) {
      const child = appendNode(view, t, node, i, NODE_BODY);
      view.bodyNode[t] = child;
      onPath[t] = 1;
      stackNode.push(child);
      stackIter.push(0);
    } else {
      appendNode(view, t, node, i, NODE_MERGE);
    }
  }
  return view;
}

/** 表示の本体 (局面 → 本体の親局面。root と、表示されない局面は -1)。 */
export function viewBodies(book: Book, view: TreeView): Int32Array {
  const out = new Int32Array(book.stateCount).fill(-1);
  for (let i = 0; i < view.size; i++) {
    if (view.kind[i] !== NODE_BODY) continue;
    const p = view.parent[i];
    if (p >= 0) out[view.state[i]] = view.state[p];
  }
  return out;
}

/** 表示ノードの手順 (ルートからの指し手の列)。合流スタブでも、そのスタブまでの実際の手順を返す。 */
export function nodeMoves(book: Book, view: TreeView, node: number): string[] {
  const out: string[] = [];
  let cur = node;
  while (view.parent[cur] >= 0) {
    const p = view.parent[cur];
    out.push(book.usiOf(view.state[p], view.moveIndex[cur]));
    cur = p;
  }
  return out.reverse();
}

/** 表示ノードの親局面 (そのノードを本体にするときの本体の親)。ルートなら -1。 */
export function parentStateOfNode(view: TreeView, node: number): number {
  const p = view.parent[node];
  return p < 0 ? -1 : view.state[p];
}

export interface BodyWarning {
  state: number;
  /** いまの本体ノードと手数 */
  bodyNode: number;
  bodyDepth: number;
  /** 方針どおりなら本体にすべき出現 (合流スタブ) */
  preferredNode: number;
  preferredDepth: number;
}

/** 本体が方針 (最短 / 最長) の出現にない局面。循環スタブは数えない。 */
export function bodyWarnings(view: TreeView, rule: BodyRule): BodyWarning[] {
  const best = new Map<number, number>();
  for (let i = 0; i < view.size; i++) {
    if (view.kind[i] !== NODE_MERGE) continue;
    const s = view.state[i];
    const cur = best.get(s);
    if (cur === undefined) {
      best.set(s, i);
      continue;
    }
    const better = rule === "longest" ? view.depth[i] > view.depth[cur] : view.depth[i] < view.depth[cur];
    if (better) best.set(s, i);
  }
  const out: BodyWarning[] = [];
  for (const [s, stub] of best) {
    const body = view.bodyNode[s];
    if (body < 0) continue;
    const bd = view.depth[body];
    const sd = view.depth[stub];
    const wrong = rule === "longest" ? sd > bd : sd < bd;
    if (wrong) out.push({ state: s, bodyNode: body, bodyDepth: bd, preferredNode: stub, preferredDepth: sd });
  }
  return out.sort((a, b) => a.bodyDepth - b.bodyDepth || a.state - b.state);
}
