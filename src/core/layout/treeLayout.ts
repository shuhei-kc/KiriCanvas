// ツリーの配置計算。
// x = 手数の列、y = 行。各列ごとに「次に空いている行」を持ち、
// 親は第 1 子と同じ行、葉は自分の列の次の空き行に置く。
// コメントの割り込み表示があるノード:
// - 積んだときに、コメントの幅の列がどれも空いている行 (仮の行) を決め、その行まで確保してから子を並べる
// - 第 1 子 (続き) を置いたら、その 1 行上へ寄せる。続きが右の列に押されて何行下に置かれても、段差は 1 行
// - 子が無ければ仮の行のまま

import { NODE_BODY, type TreeView } from "../book/unfold";

export interface TreeLayoutOptions {
  /** この局面の子を隠す (折りたたみ) */
  isCollapsed?: (state: number) => boolean;
  /**
   * ノードの右に割り込ませるコメントが何列分か (ノードの番号で引く。0 = なし)。
   * 関数でなく配列で受け取る: 全ノードについて呼ぶので、関数だと大きな定跡で配置が 4 割ほど遅くなる
   */
  commentColumns?: Uint8Array;
}

export interface TreeLayout {
  /** 列 (= 表示ルートからの手数)。表示しないノードは -1 */
  col: Int32Array;
  row: Int32Array;
  /** 子が隠れているノード (折りたたみ) */
  folded: Uint8Array;
  /** 列ごとのノード (行の昇順) */
  byColumn: Int32Array[];
  rows: number;
  columns: number;
}

/** 前回の配置の配列を使い回す (大きな定跡で、編集のたびに数 MB を確保し直さないように)。 */
interface LayoutBuffers {
  col: Int32Array;
  row: Int32Array;
  folded: Uint8Array;
  order: Int32Array;
  columnBuffer: Int32Array;
  /**
   * コメントのノード → 積んだときに仮に確保した行 (コメントのノードだけ)。
   * 行は続きの 1 行上へ寄せるので、確定した行からは逆算できない。途中からやり直すとき、
   * 続きをまだ置き終えていないコメントのノード (変わった所への道筋にある) の確保を、ここから戻す
   */
  reservedRow: Map<number, number>;
}

const buffers = new WeakMap<TreeLayout, LayoutBuffers>();

function takeBuffers(n: number, reuse?: TreeLayout): LayoutBuffers {
  const old = reuse ? buffers.get(reuse) : undefined;
  if (old && old.col.length >= n) {
    old.col.fill(-1, 0, n);
    old.row.fill(-1, 0, n);
    old.folded.fill(0, 0, n);
    old.reservedRow.clear();
    if (reuse) buffers.delete(reuse);
    return old;
  }
  // 手を足していく分の余裕を持たせる
  const cap = Math.max(16, Math.ceil(n * 1.25));
  return {
    col: new Int32Array(cap).fill(-1),
    row: new Int32Array(cap).fill(-1),
    folded: new Uint8Array(cap),
    order: new Int32Array(cap),
    columnBuffer: new Int32Array(cap),
    reservedRow: new Map(),
  };
}

/** 深さ優先の途中の状態。全部を配置するときはルートを積む所から、途中からやり直すときは復元した状態から始める */
interface Walk {
  /** 列ごとの「次に空いている行」 */
  nextRow: Int32Array;
  /** 列ごとの、行を決めたノードの数 (全部を配置するとき) / 列ごとの、次に書く位置 (途中からやり直すとき) */
  slot: Int32Array;
  /** 積んであるノード, その次の子, 1 = 第 1 子を処理済み / 2 = 行を決めた */
  stackNode: Int32Array;
  stackChild: Int32Array;
  stackFlags: Uint8Array;
  sp: number;
  /** これから積むノードと、その列 (-1 = なし) */
  pushNode: number;
  pushCol: number;
  /**
   * 行を決めたノードの書き先。
   * null = buf.order に決めた順で書く (列ごとの数は slot に数える)。
   * あれば = その配列の slot[列] の位置へ直接書く (列ごとの一覧に、決めた順 = 行の昇順で入る)
   */
  direct: Int32Array | null;
  /** buf.order に書いた数 */
  placed: number;
  /** 使った列の数 */
  columns: number;
}

function grow32(a: Int32Array, min: number): Int32Array {
  const out = new Int32Array(Math.max(min, a.length * 2));
  out.set(a);
  return out;
}

/**
 * 配置の本体: 反復の深さ優先 (再帰しない)。w の状態から、積んであるノードが無くなるまで進める。
 * 全部を配置するときも、途中からやり直すときも、同じこの手順を通る (結果が食い違わないように)。
 */
function walk(view: TreeView, firstChild: Int32Array, nextSibling: Int32Array, opts: TreeLayoutOptions, buf: LayoutBuffers, w: Walk): void {
  const { col, row, folded, order, reservedRow } = buf;
  const kind = view.kind;
  const stateOf = view.state;
  const isCollapsed = opts.isCollapsed;
  const commentColumns = opts.commentColumns;
  const direct = w.direct;
  let nextRow = w.nextRow;
  let slot = w.slot;
  let stackNode = w.stackNode;
  let stackChild = w.stackChild;
  let stackFlags = w.stackFlags;
  let sp = w.sp;
  let pushNode = w.pushNode;
  let pushCol = w.pushCol;
  let placed = w.placed;
  let columns = w.columns;
  for (;;) {
    if (pushNode >= 0) {
      // ノードを積む
      const node = pushNode;
      const c = pushCol;
      pushNode = -1;
      col[node] = c;
      if (c >= columns) columns = c + 1;
      let child = -1;
      if (kind[node] === NODE_BODY && firstChild[node] >= 0) {
        if (isCollapsed !== undefined && isCollapsed(stateOf[node])) folded[node] = 1;
        else child = firstChild[node];
      }
      let flags = 0;
      const k = commentColumns !== undefined ? commentColumns[node] : 0;
      // 子は c + 1 列、コメントは c + k 列まで使う
      if (c + k + 2 > nextRow.length) nextRow = grow32(nextRow, (c + k + 2) * 2);
      if (c + k + 2 > slot.length) slot = grow32(slot, (c + k + 2) * 2);
      if (k > 0) {
        let r = 0;
        for (let l = c; l <= c + k; l++) if (nextRow[l] > r) r = nextRow[l];
        // 仮の行。子があれば、第 1 子を置いた後で、その 1 行上へ寄せる (下の「親の第 1 子が終わった」)
        row[node] = r;
        reservedRow.set(node, r);
        if (direct !== null) direct[slot[c]++] = node;
        else {
          order[placed++] = node;
          slot[c]++;
        }
        for (let l = c; l <= c + k; l++) nextRow[l] = r + 1;
        flags = 2;
      }
      if (sp >= stackNode.length) {
        stackNode = grow32(stackNode, sp * 2);
        stackChild = grow32(stackChild, sp * 2);
        const f = new Uint8Array(sp * 2);
        f.set(stackFlags);
        stackFlags = f;
      }
      stackNode[sp] = node;
      stackChild[sp] = child;
      stackFlags[sp] = flags;
      sp++;
    }
    if (sp === 0) break;
    const top = sp - 1;
    const node = stackNode[top];
    const c = col[node];
    const child = stackChild[top];
    if (child >= 0) {
      stackChild[top] = nextSibling[child];
      if (nextRow[c] > nextRow[c + 1]) nextRow[c + 1] = nextRow[c];
      pushNode = child;
      pushCol = c + 1;
      continue;
    }
    // 子を処理し終えた
    if (stackFlags[top] === 0) {
      // 子のない葉 (または子をすべて隠したノード)
      const r = nextRow[c];
      row[node] = r;
      if (direct !== null) direct[slot[c]++] = node;
      else {
        order[placed++] = node;
        slot[c]++;
      }
      nextRow[c] = r + 1;
    }
    sp--;
    if (sp > 0) {
      const p = sp - 1;
      const pf = stackFlags[p];
      if (!(pf & 1)) {
        // 親の第 1 子が終わった: 親は第 1 子と同じ行
        const parent = stackNode[p];
        const pc = col[parent];
        if (!(pf & 2)) {
          row[parent] = row[node];
          if (direct !== null) direct[slot[pc]++] = parent;
          else {
            order[placed++] = parent;
            slot[pc]++;
          }
        }
        stackFlags[p] = pf | 3;
        if (!(pf & 2)) {
          // 親の列を第 1 子の列まで引き上げる
          if (nextRow[pc + 1] > nextRow[pc]) nextRow[pc] = nextRow[pc + 1];
        } else {
          // コメントのノード: 続き (第 1 子) の 1 行上へ寄せる。続きが右の列に押されて何行下に置かれても、段差は 1 行。
          // 第 1 子は仮の行より下にあり、その下のノードはどれも第 1 子の行以下にしか無いので、1 行上のコメントの幅は空いている。
          // コメントの幅の列は、寄せた行のすぐ下まで確保し直す (この列は、積んでからここまでほかのノードを置いていない)
          const r = row[node] - 1;
          row[parent] = r;
          const end = pc + (commentColumns as Uint8Array)[parent];
          for (let l = pc; l <= end; l++) if (nextRow[l] < r + 1) nextRow[l] = r + 1;
        }
      }
    }
  }
  w.nextRow = nextRow;
  w.slot = slot;
  w.sp = 0;
  w.placed = placed;
  w.columns = columns;
}

/** 行の数: 各列のいちばん下 (一覧の最後) の行から */
function countRows(byColumn: Int32Array[], row: Int32Array): number {
  let rows = 0;
  for (const list of byColumn) {
    if (list.length && row[list[list.length - 1]] + 1 > rows) rows = row[list[list.length - 1]] + 1;
  }
  return rows;
}

/**
 * reuse に前回の配置を渡すと、その配列を使い回す (前回の配置は使えなくなる)。
 * 返す配列は view.size より長いことがある。
 */
export function layoutTree(
  view: TreeView,
  firstChild: Int32Array,
  nextSibling: Int32Array,
  opts: TreeLayoutOptions = {},
  reuse?: TreeLayout,
): TreeLayout {
  const n = view.size;
  const buf = takeBuffers(n, reuse);
  const { col, order } = buf;
  // 列の数は深さ + コメントの列数。足りなくなったら広げる (前回の列数を目安にする)
  const guess = (reuse ? reuse.columns : 0) + 64;
  const w: Walk = {
    nextRow: new Int32Array(guess),
    slot: new Int32Array(guess),
    stackNode: new Int32Array(guess),
    stackChild: new Int32Array(guess),
    stackFlags: new Uint8Array(guess),
    sp: 0,
    pushNode: n > 0 ? 0 : -1,
    pushCol: 0,
    direct: null,
    placed: 0,
    columns: 0,
  };
  walk(view, firstChild, nextSibling, opts, buf, w);

  // 行を決めた順 (各列の中では、そのまま行の昇順) を、列ごとの一覧に分ける
  const columns = w.columns;
  const counts = w.slot;
  const byColumn: Int32Array[] = [];
  const at = new Int32Array(columns);
  let start = 0;
  for (let c = 0; c < columns; c++) {
    byColumn.push(buf.columnBuffer.subarray(start, start + counts[c]));
    at[c] = start;
    start += counts[c];
  }
  const columnBuffer = buf.columnBuffer;
  const placed = w.placed;
  for (let j = 0; j < placed; j++) {
    const i = order[j];
    columnBuffer[at[col[i]]++] = i;
  }
  const layout: TreeLayout = { col, row: buf.row, folded: buf.folded, byColumn, rows: countRows(byColumn, buf.row), columns };
  buffers.set(layout, buf);
  return layout;
}

/**
 * 配置を途中からやり直すときの、変わった所。parent の子の並びの、prev の直後 (prev が -1 なら先頭) が変わった:
 * そこにあったノード (から下) を外した (removed)、またはそこにノード (から下) を足した・戻した (inserted)。
 * - 葉に手を 1 つ足した: { parent, prev: 足す前の最後の子, resume: 足したノード, inserted: 足したノード }
 * - 最後の子の葉を外した: { parent, prev: その前の子, resume: -1, removed: [外したノード] }
 * - 手を消して続きごと外した: { parent, prev, resume: 外したノードの次の子 (無ければ -1), removed: 外したノードから下 }
 * - 消した手を戻した: { parent, prev, resume: 戻したノード, inserted: 戻したノード }
 */
export interface LayoutChange {
  parent: number;
  prev: number;
  /** 変わった所から積み直す子 (足した・戻したノードか、外したノードの次の子。無ければ -1) */
  resume: number;
  /** 外したノード (から下)。前の配置に出ていたもの */
  removed?: readonly number[];
  /** 足した・戻したノード (から下を配置する) */
  inserted?: number;
}

/**
 * 手を足した・外した・消した・戻した後の配置を、変わった所より後に行を決めるノードだけやり直して直す
 * (全部を配置し直したときと同じ結果になる)。
 * 直せないときは null (呼ぶ側が layoutTree で全部を配置し直す。そのとき layout はそのまま reuse に渡せる)。
 *
 * 配置は深さ優先で順に行を決めていくので、変わった所の番が来るより前に行を決めたノードは動かない。
 * そこで、その時点の状態 (列ごとの「次に空いている行」と、積んであるノード = parent までの道筋) を前の配置から復元して、
 * 続きだけを walk に進めさせる。大きな定跡でも、ツリーの下の方 (後ろの方) ほど軽い。
 *
 * - view・firstChild・nextSibling は、変えた後のもの。parent は本体ノード
 * - コメントの割り込みがあってもよい (opts.commentColumns。全部を配置したときと同じものを渡す)
 *
 * 復元のしかた (c = parent の列。道筋の k 列目のノードを A[k] と書く):
 * - 列の中は行を決めた順 = 行の昇順に並ぶので、「変わった所の番より前に決めたノード」は各列の一覧の先頭側にまとまる。
 *   c 列までは A[k] の行で境目を探す。A[k] 自身は、道筋の次のノードが第 1 子ならまだ行が決まっていない
 *   (第 1 子と同じ行になるので、第 1 子が済むまで待っている。parent は prev があれば第 1 子を済ませている)。
 *   c + 1 列から右は、c + 1 列目の先祖で決まる (c + 1 列の中も、行の順 = 辿った順): prev があれば、先祖の行が prev 以下のもの。
 *   無ければ、先祖の親 (c 列) の行が parent より上のもの
 * - 「次に空いている行」は、その列で最後に決めたノードの行 + 1。c 列までは、上の列の値より小さくならない
 *   (子へ降りるたびに、親の列の値まで引き上げるので)
 * - コメントの割り込みがあるノードは、積んだときに仮の行を決めて一覧に入れ、右の k 列もその行まで確保する (子は下の行から)。
 *   第 1 子を置いたら、その 1 行上へ寄せて、同じ列をそのすぐ下まで確保し直す (walk)。
 *   寄せた後は、ふつうのノードと同じく「行 + 1」がその列と右の k 列の「次に空いている行」の下限になる。
 *   そこで、変わった所の番より前に積んだコメントのノードについて、右の列の「次に空いている行」をその行 + 1 まで引き上げる。
 * - 道筋にあって、第 1 子 (続き) をまだ置き終えていないコメントのノードだけは、寄せる前の仮の行で確保している。
 *   仮の行は確定した行から逆算できないので、積んだときに覚えておき (LayoutBuffers.reservedRow)、そこから戻す。
 *   行も仮の行に戻す (続きが外されて無くなったら、仮の行のまま残る)
 * - 列ごとの一覧は、先頭側 (前に決めたもの) だけ新しい置き場所へ移し、残りは walk が書き直す
 */
export function resumeLayout(
  layout: TreeLayout,
  view: TreeView,
  firstChild: Int32Array,
  nextSibling: Int32Array,
  change: LayoutChange,
  opts: TreeLayoutOptions = {},
): TreeLayout | null {
  const buf = buffers.get(layout);
  if (!buf) return null;
  const { col, row, folded, columnBuffer } = buf;
  const { parent, prev, resume } = change;
  const removed = change.removed ?? [];
  const inserted = change.inserted ?? -1;
  const commentColumns = opts.commentColumns;
  const isCollapsed = opts.isCollapsed;
  const hasComment = (n: number) => commentColumns !== undefined && n < commentColumns.length && commentColumns[n] > 0;
  if (parent < 0 || parent >= col.length) return null;
  for (const n of removed) if (n >= col.length) return null;
  // 足した・戻したノードから下 (配置に出るかどうかは walk が決める。前の値が残らないよう消しておく)
  const insertedNodes: number[] = [];
  if (inserted >= 0) {
    const stack = [inserted];
    while (stack.length) {
      const n = stack.pop()!;
      if (n >= col.length) return null;
      insertedNodes.push(n);
      for (let ch = firstChild[n]; ch >= 0; ch = nextSibling[ch]) stack.push(ch);
    }
  }
  const clear = (nodes: readonly number[]) => {
    for (const n of nodes) {
      col[n] = -1;
      row[n] = -1;
      folded[n] = 0;
    }
  };
  const c = col[parent];
  if (c < 0) {
    // 親が畳んだ局面の下に隠れている: 変わった所も出ない。ほかは何も変わらない
    for (const n of removed) if (col[n] >= 0) return null;
    clear(removed);
    clear(insertedNodes);
    return layout;
  }
  if (folded[parent]) return null;
  // 畳んである局面に最初の子を足す・戻す: 前の配置では葉なので畳んだ印が無いが、全部を配置すると子は隠れる
  if (inserted >= 0 && isCollapsed !== undefined && isCollapsed(view.state[parent])) return null;
  if (prev >= 0 && col[prev] !== c + 1) return null;
  const old = layout.byColumn;
  const oldColumns = layout.columns;
  if (c >= oldColumns) return null;

  // 道筋 (ルート … parent)。列 = 深さ (コメントの割り込みは、右の列の行を確保するだけ)
  const path = new Int32Array(c + 1);
  for (let k = c, n = parent; k >= 0; k--, n = view.parent[n]) {
    if (n < 0 || col[n] !== k) return null;
    path[k] = n;
  }
  if (view.parent[path[0]] >= 0) return null;
  /** 道筋の k 列目のノード a は、変わった所の番の時点で第 1 子を処理し終えているか */
  const firstChildDone = (k: number, a: number): boolean => (k < c ? firstChild[a] !== path[k + 1] : prev >= 0);

  // 各列で、変わった所の番より前に行を決めたノードの数
  const before = new Int32Array(Math.max(oldColumns, c + 2));
  const parentRow = row[parent];
  const prevRow = prev >= 0 ? row[prev] : -1;
  for (let k = 0; k < oldColumns; k++) {
    const list = old[k];
    let lo = 0;
    let hi = list.length;
    if (k <= c) {
      const a = path[k];
      const r = row[a];
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (row[list[mid]] < r) lo = mid + 1;
        else hi = mid;
      }
      if (lo >= list.length || list[lo] !== a) return null;
      // 道筋の次のノード (parent なら変わった所) が第 1 子なら、まだ行が決まっていない (コメントのノードは積んだときに決まっている)
      const decided = hasComment(a) || firstChildDone(k, a);
      before[k] = lo + (decided ? 1 : 0);
    } else {
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        let a = list[mid];
        for (let d = k - c - 1; d > 0; d--) a = view.parent[a];
        const earlier = prev >= 0 ? row[a] <= prevRow : row[view.parent[a]] < parentRow;
        if (earlier) lo = mid + 1;
        else hi = mid;
      }
      before[k] = lo;
    }
  }

  // 足した・戻したノードのうち配置に出るもの (畳んだ局面の下は出ない) を、列ごとに数える
  const added: number[] = [];
  if (inserted >= 0) {
    const stack = [inserted];
    const depthOf = [c + 1];
    while (stack.length) {
      const n = stack.pop()!;
      const k = depthOf.pop()!;
      while (added.length <= k) added.push(0);
      added[k]++;
      if (view.kind[n] === NODE_BODY && firstChild[n] >= 0 && !(isCollapsed !== undefined && isCollapsed(view.state[n]))) {
        for (let ch = firstChild[n]; ch >= 0; ch = nextSibling[ch]) {
          stack.push(ch);
          depthOf.push(k + 1);
        }
      }
    }
  }

  // 外したノードのうち配置に出ていたものは、各列で、前に決めたノードのすぐ後ろにまとまっている
  const counts = new Int32Array(Math.max(oldColumns, added.length) + 1);
  for (let k = 0; k < oldColumns; k++) counts[k] = old[k].length;
  for (let k = 0; k < added.length; k++) counts[k] += added[k];
  if (removed.length) {
    const gone = new Int32Array(oldColumns);
    for (const n of removed) {
      const k = col[n];
      if (k < 0) continue;
      if (k <= c || k >= oldColumns) return null;
      gone[k]++;
    }
    const mark = new Set(removed);
    for (let k = c + 1; k < oldColumns; k++) {
      for (let j = 0; j < gone[k]; j++) if (!mark.has(old[k][before[k] + j])) return null;
      counts[k] -= gone[k];
    }
  }

  /** 積んだときに仮に確保した行 (覚えていなければ -1: 直せない) */
  const pendingRow = (n: number): number => buf.reservedRow.get(n) ?? -1;

  // コメントの割り込みで確保した行: 変わった所の番より前に積んだコメントのノードの、右の列 (前の配置で調べる)
  let reserved: Int32Array | null = null;
  if (commentColumns !== undefined) {
    const limit = Math.min(commentColumns.length, view.size);
    for (let n = 0; n < limit; n++) {
      const k = commentColumns[n];
      if (k === 0) continue;
      const cn = col[n];
      if (cn < 0) continue;
      if (cn >= oldColumns) return null;
      const list = old[cn];
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (row[list[mid]] < row[n]) lo = mid + 1;
        else hi = mid;
      }
      // 足した・戻したノードは前の配置に無い (列の値が残っていても一覧に無い)
      if (lo >= list.length || list[lo] !== n) continue;
      if (lo >= before[cn]) continue;
      if (reserved === null || reserved.length < cn + k + 1) {
        const grown = new Int32Array(Math.max(cn + k + 1, oldColumns + 2));
        if (reserved !== null) grown.set(reserved);
        reserved = grown;
      }
      // 続きをまだ置き終えていないコメントのノード (道筋にある) は、積んだときの仮の行で確保している
      const pending = cn <= c && path[cn] === n && !firstChildDone(cn, n);
      const r = pending ? pendingRow(n) : row[n];
      if (r < 0) return null;
      for (let l = cn + 1; l <= cn + k; l++) if (r + 1 > reserved[l]) reserved[l] = r + 1;
    }
  }

  let columns = counts.length;
  while (columns > 0 && counts[columns - 1] === 0) columns--;
  let total = 0;
  for (let k = 0; k < columns; k++) total += counts[k];
  if (total > columnBuffer.length) return null;

  // 列ごとの一覧の先頭側 (前に決めたもの) を新しい置き場所へ。左へ動かすものは左から、右へ動かすものは右から
  // (動かした先が、まだ動かしていない一覧の先頭側に重ならない)
  const oldStart = new Int32Array(oldColumns + 1);
  for (let k = 0; k < oldColumns; k++) oldStart[k + 1] = oldStart[k] + old[k].length;
  const newStart = new Int32Array(columns + 1);
  for (let k = 0; k < columns; k++) newStart[k + 1] = newStart[k] + counts[k];
  const moveLimit = Math.min(columns, oldColumns);
  for (let k = 0; k < moveLimit; k++) {
    if (newStart[k] < oldStart[k] && before[k] > 0) columnBuffer.copyWithin(newStart[k], oldStart[k], oldStart[k] + before[k]);
  }
  for (let k = moveLimit - 1; k >= 0; k--) {
    if (newStart[k] > oldStart[k] && before[k] > 0) columnBuffer.copyWithin(newStart[k], oldStart[k], oldStart[k] + before[k]);
  }
  for (let k = columns; k < oldColumns; k++) if (before[k] > 0) return null;

  const byColumn: Int32Array[] = [];
  const width = Math.max(columns, reserved !== null ? reserved.length : 0) + 64;
  const slot = new Int32Array(width);
  const nextRow = new Int32Array(width);
  for (let k = 0; k < columns; k++) {
    const list = columnBuffer.subarray(newStart[k], newStart[k + 1]);
    byColumn.push(list);
    const b = k < before.length ? before[k] : 0;
    slot[k] = newStart[k] + b;
    let canon = b > 0 ? row[list[b - 1]] + 1 : 0;
    // その列で最後に積んだのが、続きをまだ置き終えていないコメントのノード (道筋のノード) なら、仮の行のすぐ下
    if (b > 0 && k <= c && list[b - 1] === path[k] && hasComment(path[k]) && !firstChildDone(k, path[k])) {
      const r = pendingRow(path[k]);
      if (r < 0) return null;
      canon = r + 1;
    }
    if (reserved !== null && k < reserved.length && reserved[k] > canon) canon = reserved[k];
    nextRow[k] = k > 0 && k <= c && nextRow[k - 1] > canon ? nextRow[k - 1] : canon;
  }
  // ノードの無い列にも、コメントが確保した行がある
  if (reserved !== null) for (let k = columns; k < reserved.length; k++) nextRow[k] = reserved[k];

  // 積んであるノード = 道筋。次の子は、道筋の次のノードの弟 (parent は、変わった所から積み直す子)
  const depth = c + 65;
  const w: Walk = {
    nextRow,
    slot,
    stackNode: new Int32Array(depth),
    stackChild: new Int32Array(depth),
    stackFlags: new Uint8Array(depth),
    sp: c + 1,
    pushNode: -1,
    pushCol: 0,
    direct: columnBuffer,
    placed: 0,
    columns,
  };
  for (let k = 0; k <= c; k++) {
    const a = path[k];
    w.stackNode[k] = a;
    w.stackChild[k] = k < c ? nextSibling[path[k + 1]] : resume;
    // 1 = 第 1 子を処理済み (2 も立てる: 行が決まった)、2 = 一覧に入れた (コメントのノードは積んだときに入れる。行は第 1 子の後で寄せる)
    w.stackFlags[k] = (firstChildDone(k, a) ? 3 : 0) | (hasComment(a) ? 2 : 0);
    // 続きをまだ置き終えていないコメントのノードは、仮の行に戻す (続きが無くなれば、そのまま仮の行に残る)
    if (hasComment(a) && !firstChildDone(k, a)) row[a] = pendingRow(a);
  }
  clear(removed);
  clear(insertedNodes);
  walk(view, firstChild, nextSibling, opts, buf, w);

  // 各列をちょうど埋めたはず。合わなければ使わない (呼ぶ側が全部を配置し直す)
  if (w.columns !== columns) return null;
  for (let k = 0; k < columns; k++) if (w.slot[k] !== newStart[k + 1]) return null;
  const out: TreeLayout = { col, row, folded, byColumn, rows: countRows(byColumn, row), columns };
  buffers.delete(layout);
  buffers.set(out, buf);
  return out;
}

/**
 * 葉だったノード parent に最初の子 node を足したあとの配置を、全部やり直さずに直す。
 * 全部やり直したとき (layoutTree) と同じ結果になる場合だけ直し、そうでなければ null を返す (呼ぶ側が layoutTree でやり直す)。
 *
 * 大きな定跡では layoutTree が 1 回に数十 ms かかる (100 万局面で 40 ms ほど)。新しい手順を 1 手ずつ足していくとき、
 * 2 手目からは「葉に子を 1 つ足す」だけなので、ここで済ませる。
 *
 * 直せる条件:
 * - parent の右隣のマス (次の列の、同じ行) が空いている
 * - 次の列の、それより下にあるノードが、どれも parent より後に置かれたもの
 *   (その列でいちばん上のものの親が、parent より下の行にある。同じ列の中では、置いた順 = 行の昇順)
 * このとき子は parent の右隣に入り、ほかのノードは 1 つも動かない: 配置は列ごとの「次に空いている行」で決まり、
 * parent の列のそれは葉のときと同じ値になり、次の列のそれは parent より後のノードを置く前にどのみち同じ値まで引き上げられる。
 *
 * コメントの割り込みがある配置でも同じ (parent と node にコメントが無いことは、呼ぶ側が確かめる)。
 * コメントのノードは続きの 1 行上に寄せるが、parent の行が変わらなければ、その先祖のコメントのノードの続きの行も変わらない。
 * コメントが確保した行は、コメントのノードの列から右へ続けて確保するので、次の列に及ぶものは parent の列にも及び、parent の行より上にある。
 */
export function extendLeaf(layout: TreeLayout, view: TreeView, node: number, parent: number): TreeLayout | null {
  const buf = buffers.get(layout);
  if (!buf) return null;
  const { col, row, folded, byColumn } = layout;
  if (node >= col.length) return null;
  const c = col[parent];
  if (c < 0 || folded[parent]) return null;
  const r = row[parent];
  const cc = c + 1;
  let at = 0;
  if (cc < layout.columns) {
    const list = byColumn[cc];
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (row[list[mid]] < r) lo = mid + 1;
      else hi = mid;
    }
    at = lo;
    if (at < list.length) {
      const below = list[at];
      if (row[below] === r) return null;
      if (row[view.parent[below]] <= r) return null;
    }
  }
  let total = 0;
  let insertAt = -1;
  for (let k = 0; k < byColumn.length; k++) {
    if (k === cc) insertAt = total + at;
    total += byColumn[k].length;
  }
  if (insertAt < 0) insertAt = total;
  if (total + 1 > buf.columnBuffer.length) return null;
  // 列ごとの一覧は 1 本の配列に続けて入っている: 入れる所から後ろを 1 つずらす
  buf.columnBuffer.copyWithin(insertAt + 1, insertAt, total);
  buf.columnBuffer[insertAt] = node;
  const columns = Math.max(layout.columns, cc + 1);
  const next: Int32Array[] = [];
  let start = 0;
  for (let k = 0; k < columns; k++) {
    const count = (k < byColumn.length ? byColumn[k].length : 0) + (k === cc ? 1 : 0);
    next.push(buf.columnBuffer.subarray(start, start + count));
    start += count;
  }
  col[node] = cc;
  row[node] = r;
  folded[node] = 0;
  const out: TreeLayout = { col, row, folded, byColumn: next, rows: layout.rows, columns };
  buffers.delete(layout);
  buffers.set(out, buf);
  return out;
}

/** 局面コメントのうち **強調** の部分 (ツリーに割り込ませる部分)。無ければ "" */
export function inlineComment(comment: string | undefined): string {
  if (!comment) return "";
  const parts: string[] = [];
  for (const m of comment.matchAll(/\*\*([\s\S]+?)\*\*/g)) parts.push(m[1].replace(/\s+/g, " ").trim());
  return parts.filter(Boolean).join(" / ");
}

/** 等幅フォントでの文字幅 (半角 = 1, 全角 = 2) */
export function textUnits(text: string): number {
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    w += cp < 0x80 || (cp >= 0xff61 && cp <= 0xff9f) ? 1 : 2;
  }
  return w;
}
