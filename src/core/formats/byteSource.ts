// 大きなファイルを全部読まずに、必要な範囲だけ読むための口。
//
// 閲覧定跡 (.ybb / やねうら王 .db) は数 GB になるので、ShogiHome の on-the-fly 読み込みと同じく
// 二分探索に要る所だけ読む。ブラウザでは File (Blob) の slice を読むたびに非同期の往復がかかるので、
// 64 KiB のページ単位で読んで最近使ったページを持っておく (二分探索の上の方は毎回同じページを通る)。

export interface ByteSource {
  readonly size: number;
  /** offset から length バイト (ファイルの終わりで切れる)。 */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface BlobLike {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export class PagedSource implements ByteSource {
  readonly size: number;
  private readonly pages = new Map<number, Uint8Array>();
  private readonly loading = new Map<number, Promise<Uint8Array>>();
  /** 実際にファイルを読んだ回数とバイト数 (テストと計測用) */
  readonly stats = { reads: 0, bytes: 0 };

  constructor(
    private readonly blob: BlobLike,
    private readonly pageSize = 64 * 1024,
    private readonly maxPages = 128,
  ) {
    this.size = blob.size;
  }

  private page(index: number): Promise<Uint8Array> {
    const hit = this.pages.get(index);
    if (hit) {
      // 最近使った順に並べ直す (Map は挿入順)
      this.pages.delete(index);
      this.pages.set(index, hit);
      return Promise.resolve(hit);
    }
    let p = this.loading.get(index);
    if (!p) {
      const start = index * this.pageSize;
      const end = Math.min(this.size, start + this.pageSize);
      p = this.blob
        .slice(start, end)
        .arrayBuffer()
        .then((buf) => {
          const bytes = new Uint8Array(buf);
          this.stats.reads++;
          this.stats.bytes += bytes.length;
          this.pages.set(index, bytes);
          while (this.pages.size > this.maxPages) this.pages.delete(this.pages.keys().next().value!);
          return bytes;
        })
        .finally(() => this.loading.delete(index));
      this.loading.set(index, p);
    }
    return p;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(this.size, offset + length);
    if (offset < 0 || offset >= end) return new Uint8Array(0);
    const first = Math.floor(offset / this.pageSize);
    const last = Math.floor((end - 1) / this.pageSize);
    if (first === last) {
      const page = await this.page(first);
      const at = offset - first * this.pageSize;
      return page.subarray(at, at + (end - offset));
    }
    const out = new Uint8Array(end - offset);
    const pages = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => this.page(first + i)));
    for (let i = 0; i < pages.length; i++) {
      const pageStart = (first + i) * this.pageSize;
      const from = Math.max(offset, pageStart) - pageStart;
      const to = Math.min(end, pageStart + pages[i].length) - pageStart;
      out.set(pages[i].subarray(from, to), pageStart + from - offset);
    }
    return out;
  }
}
