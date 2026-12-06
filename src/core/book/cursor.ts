// ツリー上の選択と「実際に辿った手順」をキー操作で動かす。UI から独立させてテストする。
//
// 合流の扱い (2026-11 決定):
// - 合流スタブ (と循環スタブ) をクリック、または → で入ると、すぐ本体へ移る。
//   手順 (棋譜) はスタブまでの実際の手順のまま。
// - 移った直後に ← を押すと、元のスタブに戻る。このときは再び本体へは移らない。
// - スタブにいるとき → を押すと、本体の続き (第 1 候補) へ進む。
// - ↑↓ で候補を順に見ているときにスタブへ来ても移らない (並びを見ている途中で飛ばないように)。
// - ← は実際に辿った手順を 1 手戻る。

import type { Book } from "./book";
import { NODE_LOOP, NODE_MERGE, type TreeView, nextCapacity } from "./unfold";

export interface TreeLinks {
  firstChild: Int32Array;
  lastChild: Int32Array;
  nextSibling: Int32Array;
  prevSibling: Int32Array;
}

function allocLinks(cap: number): TreeLinks {
  return {
    firstChild: new Int32Array(cap).fill(-1),
    lastChild: new Int32Array(cap).fill(-1),
    nextSibling: new Int32Array(cap).fill(-1),
    prevSibling: new Int32Array(cap).fill(-1),
  };
}

/** reuse に前のつながりを渡すと、足りていればその配列を使い回す (前のつながりは使えなくなる)。 */
export function treeLinks(view: TreeView, reuse?: TreeLinks): TreeLinks {
  const need = Math.max(view.size, view.state.length);
  let links: TreeLinks;
  if (reuse && reuse.firstChild.length >= need) {
    links = reuse;
    links.firstChild.fill(-1);
    links.lastChild.fill(-1);
    links.nextSibling.fill(-1);
    links.prevSibling.fill(-1);
  } else links = allocLinks(need);
  const { firstChild, lastChild, nextSibling, prevSibling } = links;
  // 同じ親の子は候補順に番号が増える (unfold は先行順、増分で足すノードは末尾の候補)
  for (let i = 1; i < view.size; i++) {
    const p = view.parent[i];
    if (lastChild[p] < 0) firstChild[p] = i;
    else {
      nextSibling[lastChild[p]] = i;
      prevSibling[i] = lastChild[p];
    }
    lastChild[p] = i;
  }
  return links;
}

/** 表示ノード node (親 parent の最後の子) を足す。配列が足りなければ広げる。 */
export function appendLink(links: TreeLinks, node: number, parent: number): void {
  if (node >= links.firstChild.length) {
    const grown = allocLinks(nextCapacity(links.firstChild.length, node + 1));
    grown.firstChild.set(links.firstChild);
    grown.lastChild.set(links.lastChild);
    grown.nextSibling.set(links.nextSibling);
    grown.prevSibling.set(links.prevSibling);
    Object.assign(links, grown);
  }
  links.firstChild[node] = -1;
  links.lastChild[node] = -1;
  links.nextSibling[node] = -1;
  const last = links.lastChild[parent];
  links.prevSibling[node] = last;
  if (last < 0) links.firstChild[parent] = node;
  else links.nextSibling[last] = node;
  links.lastChild[parent] = node;
}

/** appendLink で足した葉を外す (直後の取り消し用)。 */
export function removeLastLink(links: TreeLinks, node: number, parent: number): void {
  const prev = links.prevSibling[node];
  if (prev < 0) links.firstChild[parent] = -1;
  else links.nextSibling[prev] = -1;
  links.lastChild[parent] = prev;
  links.prevSibling[node] = -1;
}

/** parent の子 node を、兄弟のつながりから外す (どこにあってもよい)。node の前後は呼ぶ側が覚えておく (attachBetween で戻す) */
export function detachChild(links: TreeLinks, node: number, parent: number): void {
  const prev = links.prevSibling[node];
  const next = links.nextSibling[node];
  if (prev < 0) links.firstChild[parent] = next;
  else links.nextSibling[prev] = next;
  if (next < 0) links.lastChild[parent] = prev;
  else links.prevSibling[next] = prev;
}

/** detachChild で外した node を、parent の子の prev と next の間 (外す前の場所) に戻す */
export function attachBetween(links: TreeLinks, node: number, parent: number, prev: number, next: number): void {
  links.prevSibling[node] = prev;
  links.nextSibling[node] = next;
  if (prev < 0) links.firstChild[parent] = node;
  else links.nextSibling[prev] = node;
  if (next < 0) links.lastChild[parent] = node;
  else links.prevSibling[next] = node;
}

/** parent の子を、並べたい順 (order) に繋ぎ直す。 */
export function relinkChildren(links: TreeLinks, parent: number, order: readonly number[]): void {
  links.firstChild[parent] = order.length ? order[0] : -1;
  links.lastChild[parent] = order.length ? order[order.length - 1] : -1;
  for (let k = 0; k < order.length; k++) {
    links.prevSibling[order[k]] = k > 0 ? order[k - 1] : -1;
    links.nextSibling[order[k]] = k + 1 < order.length ? order[k + 1] : -1;
  }
}

export class TreeCursor {
  /** 選んでいる表示ノード */
  node = 0;
  /** 表示のルートから実際に辿った指し手 */
  path: string[] = [];
  /** path の各手番の局面 (先頭はルート) */
  states: number[];
  /** 合流スタブから本体へ移った直後なら、そのスタブ。← で戻る先 */
  arrival = -1;
  private readonly links: TreeLinks;

  constructor(
    readonly book: Book,
    readonly view: TreeView,
    links?: TreeLinks,
  ) {
    this.links = links ?? treeLinks(view);
    this.states = [view.state[0]];
  }

  /** いまの局面 (選んでいるのがスタブでも本体でも同じ局面) */
  get state(): number {
    return this.states[this.states.length - 1];
  }

  private isStub(n: number): boolean {
    const k = this.view.kind[n];
    return k === NODE_MERGE || k === NODE_LOOP;
  }

  private moveOf(n: number): string {
    return this.book.usiOf(this.view.state[this.view.parent[n]], this.view.moveIndex[n]);
  }

  /** スタブなら本体へ移る (arrival に元のスタブを覚える)。 */
  private enter(n: number): void {
    if (this.isStub(n)) {
      const body = this.view.bodyNode[this.view.state[n]];
      if (body >= 0) {
        this.arrival = n;
        this.node = body;
        return;
      }
    }
    this.arrival = -1;
    this.node = n;
  }

  /** クリックで選ぶ。手順はそのノードまでのツリー上の手順になる。 */
  select(n: number): void {
    const moves: string[] = [];
    const states: number[] = [];
    let cur = n;
    while (cur > 0) {
      moves.push(this.moveOf(cur));
      states.push(this.view.state[cur]);
      cur = this.view.parent[cur];
    }
    states.push(this.view.state[0]);
    this.path = moves.reverse();
    this.states = states.reverse();
    this.enter(n);
  }

  /**
   * ルートからの手順を辿り直す (定跡を編集してツリーを作り直したあとに使う)。
   * 辿れたところまでの手数を返す。最後がスタブなら、pin = true でスタブに留まり、
   * false なら本体へ移る (直後の ← でスタブに戻れる)。
   */
  follow(moves: readonly string[], pin = false): number {
    this.node = 0;
    this.path = [];
    this.states = [this.view.state[0]];
    this.arrival = -1;
    let done = 0;
    for (const usi of moves) {
      const from = this.isStub(this.node) ? this.view.bodyNode[this.view.state[this.node]] : this.node;
      if (from < 0) break;
      let c = this.links.firstChild[from];
      while (c >= 0 && this.moveOf(c) !== usi) c = this.links.nextSibling[c];
      if (c < 0) break;
      this.path.push(usi);
      this.states.push(this.view.state[c]);
      this.node = c;
      done++;
    }
    if (!pin) this.enter(this.node);
    return done;
  }

  /** 選んでいるのがスタブ (本体へ移らずに留まっている) か */
  get onStub(): boolean {
    return this.isStub(this.node);
  }

  /** 選んでいるノードの兄弟 (同じ親の子、候補順) */
  siblings(n = this.node): number[] {
    const p = this.view.parent[n];
    if (p < 0) return [n];
    const out: number[] = [];
    for (let c = this.links.firstChild[p]; c >= 0; c = this.links.nextSibling[c]) out.push(c);
    return out;
  }

  get treeLinks(): TreeLinks {
    return this.links;
  }

  /** いまの局面から usi の手 (ツリーにある手) へ進む。スタブにいるときは本体から。 */
  goChild(usi: string): boolean {
    const from = this.isStub(this.node) ? this.view.bodyNode[this.view.state[this.node]] : this.node;
    if (from < 0) return false;
    for (let c = this.links.firstChild[from]; c >= 0; c = this.links.nextSibling[c]) {
      if (this.moveOf(c) !== usi) continue;
      this.path.push(usi);
      this.states.push(this.view.state[c]);
      this.enter(c);
      return true;
    }
    return false;
  }

  /** 本体へ移らずに選ぶ (右クリックメニューから合流スタブ自体を操作するとき)。 */
  selectPinned(n: number): void {
    this.select(n);
    this.node = n;
    this.arrival = -1;
  }

  /** 第 1 候補へ進む。スタブにいるときは本体の続きへ。 */
  right(): boolean {
    const from = this.isStub(this.node) ? this.view.bodyNode[this.view.state[this.node]] : this.node;
    if (from < 0) return false;
    const c = this.links.firstChild[from];
    if (c < 0) return false;
    this.path.push(this.moveOf(c));
    this.states.push(this.view.state[c]);
    this.enter(c);
    return true;
  }

  /** 1 手戻る。本体へ移った直後なら、元のスタブへ戻る (手順は変えない)。 */
  left(): boolean {
    if (this.arrival >= 0) {
      this.node = this.arrival;
      this.arrival = -1;
      return true;
    }
    if (!this.path.length) return false;
    this.path.pop();
    this.states.pop();
    const target = this.state;
    const p = this.view.parent[this.node];
    this.node = p >= 0 && this.view.state[p] === target ? p : this.view.bodyNode[target];
    this.arrival = -1;
    return true;
  }

  up(): boolean {
    return this.sibling(this.links.prevSibling[this.node]);
  }

  down(): boolean {
    return this.sibling(this.links.nextSibling[this.node]);
  }

  /** 同じ局面の別の候補へ。スタブでも本体へは移らない。 */
  private sibling(s: number): boolean {
    if (s < 0) return false;
    const p = this.view.parent[s];
    const prev = this.states[this.states.length - 2];
    if (this.states.length >= 2 && this.view.state[p] === prev) {
      this.path[this.path.length - 1] = this.moveOf(s);
      this.states[this.states.length - 1] = this.view.state[s];
      this.node = s;
      this.arrival = -1;
    } else {
      // 実際の手順と親が違う (合流して本体側にいる): ツリー上の手順に切り替える
      this.select(s);
      this.node = s;
      this.arrival = -1;
    }
    return true;
  }
}
