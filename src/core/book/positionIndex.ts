// 局面ハッシュ (64bit を lo/hi で持つ) → 局面番号 の開番地法ハッシュ表。
// 100 万局面でも Map<string, number> より軽く速い。
//
// 表が持つのは局面番号だけ。ハッシュそのものは Book が局面ごとに持っている配列 (keyLo / keyHi) を見る
// (表にも写しを持つと、100 万局面で 16 MB ほど二重になる)。
// 表に入れた局面のハッシュは、入れたあと書き換えないこと。

/** 局面番号 → ハッシュの半分。配列は広げるときに取り替わるので、入れ物ごと受け取る */
export interface KeyStore {
  data: Uint32Array;
}

export class PositionIndex {
  private values: Int32Array; // 局面番号 + 1 (0 = 空き)
  private mask: number;
  size = 0;

  constructor(
    expected: number,
    private readonly keyLo: KeyStore,
    private readonly keyHi: KeyStore,
  ) {
    let cap = 16;
    while (cap < expected * 2) cap *= 2;
    this.values = new Int32Array(cap);
    this.mask = cap - 1;
  }

  private slot(lo: number, hi: number): number {
    // lo/hi はすでに一様なので、混ぜて下位ビットを使うだけでよい
    return (Math.imul(lo ^ (hi * 0x9e3779b1), 0x85ebca6b) >>> 0) & this.mask;
  }

  get(lo: number, hi: number): number {
    const keyLo = this.keyLo.data;
    const keyHi = this.keyHi.data;
    let i = this.slot(lo, hi);
    for (;;) {
      const v = this.values[i];
      if (v === 0) return -1;
      if (keyLo[v - 1] === lo && keyHi[v - 1] === hi) return v - 1;
      i = (i + 1) & this.mask;
    }
  }

  /**
   * 既に同じキーがあれば何もせず既存の値を返す。
   * 呼ぶ前に、state のハッシュ (lo, hi) を keyLo / keyHi に書いておくこと。
   */
  setIfAbsent(lo: number, hi: number, state: number): number {
    if ((this.size + 1) * 2 > this.values.length) this.grow();
    const keyLo = this.keyLo.data;
    const keyHi = this.keyHi.data;
    let i = this.slot(lo, hi);
    for (;;) {
      const v = this.values[i];
      if (v === 0) {
        this.values[i] = state + 1;
        this.size++;
        return state;
      }
      if (keyLo[v - 1] === lo && keyHi[v - 1] === hi) return v - 1;
      i = (i + 1) & this.mask;
    }
  }

  private grow(): void {
    const oldValues = this.values;
    const keyLo = this.keyLo.data;
    const keyHi = this.keyHi.data;
    const cap = oldValues.length * 2;
    this.values = new Int32Array(cap);
    this.mask = cap - 1;
    // 入っているキーはどれも違うので、空きを探して置くだけでよい
    for (let j = 0; j < oldValues.length; j++) {
      const v = oldValues[j];
      if (!v) continue;
      let i = this.slot(keyLo[v - 1], keyHi[v - 1]);
      while (this.values[i] !== 0) i = (i + 1) & this.mask;
      this.values[i] = v;
    }
  }
}
