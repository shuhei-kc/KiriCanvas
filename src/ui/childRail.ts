// 候補レール: あるノードの子 (候補) を、候補順に縦に並べたときの行を決める (画面から切り離してテストする)。
// 見えている子は本物の行のまま。画面外の子はゴーストとして、見えている子のすぐ上・すぐ下の空いている行に寄せる。

export interface RailSlot {
  node: number;
  row: number;
  ghost: boolean;
}

export interface RailInput {
  /** 子のノードを候補順に */
  kids: readonly number[];
  rowOf: (node: number) => number;
  isVisible: (node: number) => boolean;
  /** その行が子の列で本物のノードに使われているか */
  occupied: (row: number) => boolean;
  /** 親のノードの行 */
  parentRow: number;
  /** 画面に入る行の範囲 */
  topRow: number;
  bottomRow: number;
}

/**
 * 候補順のまま、行が上から下へ増えるように並べる。本物のノードとは重ならない。
 * ゴーストは画面に入りきらなければ画面の外まで続く (描くのは入る分だけ。ドラッグはそこまでスクロールできる)。
 * 子が 1 つも見えていないときは親の横から並べ、下にはみ出すなら画面に収まるよう上へ寄せる。
 */
export function childRail(o: RailInput): RailSlot[] {
  const n = o.kids.length;
  const slots = new Array<RailSlot>(n);
  let first = -1;
  let last = -1;
  o.kids.forEach((k, i) => {
    if (!o.isVisible(k)) return;
    if (first < 0) first = i;
    last = i;
  });
  const down = (from: number, start: number) => {
    let r = start;
    for (let k = from; k < n; k++) {
      while (o.occupied(r)) r++;
      slots[k] = { node: o.kids[k], row: r++, ghost: true };
    }
  };
  if (first < 0) {
    down(0, Math.max(o.topRow, Math.min(o.parentRow, o.bottomRow - n + 1)));
    return slots;
  }
  for (let k = first; k <= last; k++) slots[k] = { node: o.kids[k], row: o.rowOf(o.kids[k]), ghost: false };
  let r = o.rowOf(o.kids[first]) - 1;
  for (let k = first - 1; k >= 0; k--) {
    while (o.occupied(r)) r--;
    slots[k] = { node: o.kids[k], row: r--, ghost: true };
  }
  down(last + 1, o.rowOf(o.kids[last]) + 1);
  return slots;
}

/** 動かしている子を除いた並びのうち、位置 center の入る番号 (centers は上から順)。 */
export function insertionIndex(centers: readonly number[], center: number): number {
  let i = 0;
  while (i < centers.length && centers[i] < center) i++;
  return i;
}
