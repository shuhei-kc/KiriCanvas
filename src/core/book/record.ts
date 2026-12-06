// 棋譜 (履歴)。ツリーの選択とは独立に持ち、ツリーの選択はこの「いまの位置」を映す。
//
// - いまの手順 (moves) と、いまの位置 (ply) を持つ。
// - 履歴の途中の局面へ移る (← で戻る・上の局面をクリックする・棋譜欄で戻る) ときは、位置だけ動かす。
//   その先の手は消さない。
// - 違う手を選んだ・指したときは、いまの手順がその手順に替わる。前の手順は消さず、変化として残る:
//   通った手順はすべて、KIF と同じく本譜と変化の木 (variations) に入る。最初の手順が本譜。
// - 変化の中で行ったことのある手へ戻ると、その先 (前に通った続き) もいまの手順に戻る。
// - 定跡に無い手も持てる (盤で指したがツリーに追加しなかった手)。

/** 本譜と変化の木の 1 手。children[0] が本筋の続き、children[1..] がその手の変化 (作った順)。 */
export interface VariationNode {
  usi: string;
  children: VariationNode[];
}

export class MoveRecord {
  private _moves: string[] = [];
  /** 開始局面の次の手たち (roots[0] から本譜) */
  private roots: VariationNode[] = [];
  /** いまの位置 (0 = 開始局面、moves.length = 最後の手を指した局面) */
  ply = 0;

  /** 開始局面からのいまの手順 (USI)。差し替えると、その手順も木に入る (本譜は替えない) */
  get moves(): string[] {
    return this._moves;
  }
  set moves(line: string[]) {
    this._moves = line;
    this.merge(line);
  }

  /** いまの局面までの手順 */
  get current(): string[] {
    return this._moves.slice(0, this.ply);
  }

  /** いまの位置の次の手 (履歴の続き)。無ければ undefined */
  get next(): string | undefined {
    return this._moves[this.ply];
  }

  get length(): number {
    return this._moves.length;
  }

  /** 本譜と変化の木 (読むだけ。棋譜欄の表示用) */
  get variations(): readonly VariationNode[] {
    return this.roots;
  }

  /** path が履歴の先頭部分と一致するか */
  isPrefix(path: readonly string[]): boolean {
    if (path.length > this._moves.length) return false;
    for (let i = 0; i < path.length; i++) if (this._moves[i] !== path[i]) return false;
    return true;
  }

  /**
   * 手順の局面へ移る。履歴の途中なら位置だけ動かす。違うなら、いまの手順をその手順に替える
   * (木で前に通った続きがあれば、それも付ける)。前の手順は変化として残る。
   */
  goTo(path: readonly string[]): void {
    if (!this.isPrefix(path)) this.moves = [...path, ...this.continuation(path)];
    this.ply = path.length;
  }

  /** 履歴の中で位置だけ動かす。 */
  seek(ply: number): void {
    this.ply = Math.max(0, Math.min(this._moves.length, ply));
  }

  /** ply 手目より先を捨てる (直前に指した手の成・不成を入れ替えるときの指し直し)。捨てた手から先は、変化ごと木からも消す。 */
  truncate(ply: number): void {
    if (ply < this._moves.length) {
      const parent = this.childrenAt(this._moves.slice(0, ply));
      const i = parent?.findIndex((n) => n.usi === this._moves[ply]) ?? -1;
      if (parent && i >= 0) parent.splice(i, 1);
      this._moves = this._moves.slice(0, ply);
    }
    if (this.ply > ply) this.ply = ply;
  }

  clear(): void {
    this._moves = [];
    this.roots = [];
    this.ply = 0;
  }

  /**
   * 本譜を替える (棋譜を読み込んだとき・追従で手順が置き換わったとき)。lines[0] が本譜、残りは変化として足す。
   * いまの手順は本譜、位置は ply。
   */
  reset(lines: readonly (readonly string[])[], ply: number): void {
    this.roots = [];
    for (const line of lines) this.merge(line);
    this._moves = [...(lines[0] ?? [])];
    this.seek(ply);
  }

  /** ほかの棋譜の手順・位置・本譜と変化をそのまま持ってくる (木は共有せず写す) */
  copyFrom(other: MoveRecord): void {
    const copy = (nodes: readonly VariationNode[]): VariationNode[] => nodes.map((n) => ({ usi: n.usi, children: copy(n.children) }));
    this.roots = copy(other.roots);
    this._moves = [...other._moves];
    this.ply = other.ply;
  }

  /** 写し (手順・位置・本譜と変化。木は共有しない) */
  clone(): MoveRecord {
    const r = new MoveRecord();
    r.copyFrom(this);
    return r;
  }

  /** いまの手順を本譜にする (通る手を、それぞれの分かれ目で先頭に並べ替える)。 */
  promote(): void {
    let level = this.roots;
    for (const usi of this._moves) {
      const i = level.findIndex((n) => n.usi === usi);
      if (i < 0) return;
      const [node] = level.splice(i, 1);
      level.unshift(node);
      level = node.children;
    }
  }

  /** いまの手順が本譜か (いまの手順の手が、どの分かれ目でも先頭) */
  get onMainLine(): boolean {
    let level = this.roots;
    for (const usi of this._moves) {
      if (level[0]?.usi !== usi) return false;
      level = level[0].children;
    }
    return true;
  }

  /** 手順を木に入れる (無い手は、その分かれ目の最後に足す = 先にあった手順が本筋のまま) */
  private merge(line: readonly string[]): void {
    let level = this.roots;
    for (const usi of line) {
      let node = level.find((n) => n.usi === usi);
      if (!node) {
        node = { usi, children: [] };
        level.push(node);
      }
      level = node.children;
    }
  }

  /** 手順の局面の次の手たち (木に無い手順なら undefined) */
  private childrenAt(path: readonly string[]): VariationNode[] | undefined {
    let level = this.roots;
    for (const usi of path) {
      const node = level.find((n) => n.usi === usi);
      if (!node) return undefined;
      level = node.children;
    }
    return level;
  }

  /** 手順の局面から先、木で本筋の続き (children[0] をたどる) */
  private continuation(path: readonly string[]): string[] {
    const out: string[] = [];
    let level = this.childrenAt(path);
    while (level?.length) {
      out.push(level[0].usi);
      level = level[0].children;
    }
    return out;
  }
}
