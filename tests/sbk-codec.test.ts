import { describe, expect, it } from "vitest";
import { decodeEval, decodeSbk, encodeEval, encodeSbk, evalHead, headerFields } from "../src/core/sbk/codec";
import { Reader, Writer } from "../src/core/sbk/wire";
import { PRIVATE_SBK, SAMPLE_SBK, equalBytes, readIfExists } from "./helpers";

describe("wire", () => {
  it("round-trips varints including negative int32 and 64bit values", () => {
    const w = new Writer(8);
    const values: Array<[number, number]> = [
      [0, 0],
      [1, 0],
      [127, 0],
      [128, 0],
      [0xffffffff, 0],
      [0x12345678, 0x9abcdef0],
      [0xffffffff, 0xffffffff],
    ];
    for (const [lo, hi] of values) w.varint64(lo, hi);
    w.int32(-1);
    w.int32(-2147483648);
    const r = new Reader(w.finish());
    for (const [lo, hi] of values) {
      r.varint();
      expect([r.lo, r.hi]).toEqual([lo >>> 0, hi >>> 0]);
    }
    expect(r.int32()).toBe(-1);
    expect(r.int32()).toBe(-2147483648);
    expect(r.done).toBe(true);
  });
});

describe("Writer.take (コピーせずに渡す)", () => {
  it("書いた範囲だけを指し、渡したあとの Writer は空から書ける", () => {
    const w = new Writer(4);
    w.bytes(new Uint8Array([1, 2, 3, 4, 5, 6]));
    const view = w.view();
    const out = w.take();
    expect([...out]).toEqual([1, 2, 3, 4, 5, 6]);
    // 写しではない (同じバッファ)。余白があっても、長さは書いた分だけ
    expect(out.buffer).toBe(view.buffer);
    expect(out.byteOffset).toBe(0);
    expect(w.length).toBe(0);
    w.bytes(new Uint8Array([9, 9, 9]));
    expect([...w.finish()]).toEqual([9, 9, 9]);
    // 渡したものは、あとから書いても変わらない
    expect([...out]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("encodeSbk の結果は、余白つきのバッファでも Blob にすると書いた分だけになる", async () => {
    const sample = readIfExists(SAMPLE_SBK)!;
    const out = encodeSbk(decodeSbk(sample));
    expect(out.length).toBe(sample.length);
    const blob = new Blob([out as unknown as BlobPart]);
    expect(blob.size).toBe(sample.length);
    expect(equalBytes(new Uint8Array(await blob.arrayBuffer()), sample)).toBe(true);
  });
});

describe("evalHead (評価値と深さだけ読む)", () => {
  it("decodeEval の value / depth と同じ", () => {
    const head = { value: 0, depth: 0 };
    const cases = [
      { value: 0, depth: 0, selDepth: 0, nodes: 0n, variation: "" },
      { value: -123, depth: 30, selDepth: 40, nodes: 123456789012n, variation: "8c8d 2f2e", engineName: "test" },
      { value: 2147483647, depth: 1, selDepth: 0, nodes: -1n, variation: "日本語の読み筋", engineName: "" },
      { value: -2147483648, depth: 127, selDepth: 128, nodes: 1n, variation: "x".repeat(300) },
    ];
    for (const c of cases) {
      const raw = encodeEval(c);
      evalHead(raw, head);
      const full = decodeEval(raw);
      expect(head).toEqual({ value: full.value, depth: full.depth });
    }
    // 知らないフィールドと、同じフィールドが 2 回あるもの (後の値): どちらも同じに読む
    const w = new Writer(16);
    w.tag(1, 0);
    w.int32(5);
    w.tag(9, 2);
    w.uint(2);
    w.bytes(new Uint8Array([7, 7]));
    w.tag(2, 0);
    w.int32(12);
    w.tag(1, 0);
    w.int32(-8);
    const odd = w.finish();
    evalHead(odd, head);
    expect(head).toEqual({ value: -8, depth: 12 });
    expect(decodeEval(odd)).toMatchObject(head);
  });

  it("壊れた記録は、decodeEval が読めないときだけ読めない", () => {
    const head = { value: 0, depth: 0 };
    // 途中で切れた varint、使えないワイヤ型: どちらも読めない
    for (const bad of [new Uint8Array([0x08, 0x80]), new Uint8Array([0x0b])]) {
      expect(() => decodeEval(bad)).toThrow();
      expect(() => evalHead(bad, head)).toThrow();
    }
    // 文字列の長さが末尾を越えているもの: decodeEval は読めるところまで読む。evalHead も失敗しない
    const over = new Uint8Array([0x08, 0x05, 0x2a, 0x10, 0x41]);
    expect(decodeEval(over).value).toBe(5);
    evalHead(over, head);
    expect(head.value).toBe(5);
  });
});

function checkRoundTrip(buf: Uint8Array) {
  const f = decodeSbk(buf);
  // 未変更なら元のバイト列をそのまま使う
  expect(equalBytes(encodeSbk(f), buf)).toBe(true);
  // 元のバイト列を使わずに全部書き直しても、ShogiGUI の出力と同じバイト列になる
  const rewritten = encodeSbk({ ...f, rawSource: undefined });
  expect(equalBytes(rewritten, buf)).toBe(true);
  return f;
}

describe("sbk codec", () => {
  const sample = readIfExists(SAMPLE_SBK);

  it.runIf(sample)("decodes the bundled sample", () => {
    const f = checkRoundTrip(sample!);
    expect(f.stateCount).toBe(94);
    expect(f.moveCode.length).toBe(110);
    expect([...f.positions.keys()]).toEqual([0]);
    expect(f.author).toBeUndefined();
  });

  it.runIf(readIfExists(PRIVATE_SBK))("round-trips the private large sbk byte for byte", () => {
    checkRoundTrip(readIfExists(PRIVATE_SBK)!);
  });

  it("encodes edited content and reads it back", () => {
    const base = decodeSbk(encodeSbk({
      author: undefined,
      description: undefined,
      stateCount: 2,
      boardKeyLo: new Uint32Array([0, 0]),
      boardKeyHi: new Uint32Array([0, 0]),
      handKey: new Uint32Array([0, 1]),
      games: new Int32Array([1, 1]),
      wonBlack: new Int32Array(2),
      wonWhite: new Int32Array(2),
      positions: new Map([[0, "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1"]]),
      comments: new Map([[1, "角換わり\n**本線**"]]),
      evals: new Map([[1, [encodeEval({ value: -123, depth: 30, selDepth: 40, nodes: 123456789012n, variation: "8c8d 2f2e", engineName: "test" })]]]),
      movesStart: new Uint32Array([0, 1, 1]),
      moveCode: new Int32Array([0x01002627]),
      moveMark: new Int32Array([2]),
      moveWeight: new Int32Array([5]),
      moveNext: new Int32Array([1]),
      stateUnknown: new Map(),
      moveUnknown: new Map(),
      topBefore: headerFields("作者", ""),
      topAfter: [],
    }));
    expect(base.author).toBe("作者");
    expect(base.description).toBe("");
    expect(base.comments.get(1)).toBe("角換わり\n**本線**");
    expect(base.moveWeight[0]).toBe(5);
    expect(base.moveMark[0]).toBe(2);
    expect(base.handKey[1]).toBe(1);
    const e = decodeEval(base.evals.get(1)![0]);
    expect(e).toEqual({ value: -123, depth: 30, selDepth: 40, nodes: 123456789012n, variation: "8c8d 2f2e", engineName: "test" });
    // 解析は写さず、元のバイト列の中を指す
    expect(base.evals.get(1)![0].buffer).toBe(base.source!.buffer);
  });
});

describe("Reader の速い読み方 (1・2 バイト) は一般の読み方と同じ", () => {
  it("境目の値と負数", () => {
    const values = [0, 1, 127, 128, 255, 16383, 16384, 2 ** 21 - 1, 2 ** 21, 2 ** 31 - 1];
    const w = new Writer();
    for (const v of values) w.uint(v);
    for (const v of [-1, -128, -(2 ** 31)]) w.int32(v);
    const r = new Reader(w.finish());
    for (const v of values) expect(r.uint()).toBe(v);
    for (const v of [-1, -128, -(2 ** 31)]) expect(r.int32()).toBe(v);
    expect(r.done).toBe(true);
    // 冗長な 2 バイト表現 (0x80 0x00 = 0) も同じに読む
    expect(new Reader(new Uint8Array([0x80, 0x00])).uint()).toBe(0);
    // 途中で切れていれば読めない
    expect(() => new Reader(new Uint8Array([0x80])).uint()).toThrow();
  });
});
