// .zip に入れた定跡を開くため、zip から 1 つ取り出す。

/** zip から最初に条件に合うファイルを取り出す (無圧縮と deflate に対応)。 */
export async function unzipFirst(zip: Uint8Array, match: (name: string) => boolean): Promise<{ name: string; data: Uint8Array } | null> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // 末尾の終端レコードから中央ディレクトリを探す
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) return null;
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!match(name)) continue;
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const raw = zip.subarray(start, start + size);
    if (method === 0) return { name, data: raw.slice() };
    if (method === 8) {
      const stream = new Blob([raw as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return { name, data: new Uint8Array(await new Response(stream).arrayBuffer()) };
    }
    return null;
  }
  return null;
}
