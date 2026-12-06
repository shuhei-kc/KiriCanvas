// 長い指し手 (「５五銀右上不成」など) が決まった幅に入り切らないとき、文字を小さくしてちょうど入り切るようにする。
// 切れたり「…」になったりしない (どの手か読めなくなるため)。入り切るものは元の大きさのまま。
//
// - canvas (ツリーのノード): fitFontPx。文字の幅は大きさに比例するので、100px で 1 回測って覚えておく。
// - 表のセル (候補手・前例の指し手): v-fit-text。セルの幅と中身の幅を比べ、はみ出す分だけ font-size を下げる。

import type { Directive } from "vue";

const widths = new Map<string, number>();
const WIDTHS_MAX = 20_000;

/** text を font-size 100px で描いたときの幅 (覚えておく。ctx.font は変わる) */
function widthAt100(ctx: CanvasRenderingContext2D, text: string, weight: number, family: string): number {
  const key = `${weight}|${family}|${text}`;
  let w = widths.get(key);
  if (w === undefined) {
    ctx.font = `${weight} 100px ${family}`;
    w = ctx.measureText(text).width;
    if (widths.size >= WIDTHS_MAX) widths.clear();
    widths.set(key, w);
  }
  return w;
}

/** 幅 avail に入り切る文字の大きさ (入り切れば basePx のまま)。ctx.font は変わる */
export function fitFontPx(ctx: CanvasRenderingContext2D, text: string, basePx: number, avail: number, weight = 400, family = "sans-serif"): number {
  const w = (widthAt100(ctx, text, weight, family) * basePx) / 100;
  return w <= avail || avail <= 0 ? basePx : (basePx * avail) / w;
}

/** text を size px で描いたときの幅 */
export function textWidthPx(ctx: CanvasRenderingContext2D, text: string, size: number, weight = 400, family = "sans-serif"): number {
  return (widthAt100(ctx, text, weight, family) * size) / 100;
}

/** 字形が変わったら (Web フォントを読み終えたら) 測り直す */
export function clearTextWidths(): void {
  widths.clear();
}

function fitCell(el: HTMLElement): void {
  el.style.fontSize = "";
  const text = el.textContent ?? "";
  if (!text) return;
  const cs = getComputedStyle(el);
  // clientWidth は整数に丸めるので、端数まで測る (丸めで広く見えると、1 px ほどはみ出して「…」になる)
  const px = (v: string) => parseFloat(v) || 0;
  const avail = el.getBoundingClientRect().width - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.borderLeftWidth) - px(cs.borderRightWidth);
  if (avail <= 0) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const width = () => range.getBoundingClientRect().width;
  let need = width();
  if (need <= avail) return;
  // 文字の幅は大きさにほぼ比例するが、丸めで少しずれる。測り直して、まだはみ出せば少しずつ下げる
  let size = Math.floor(((parseFloat(cs.fontSize) * avail) / need) * 10) / 10;
  for (let k = 0; k < 8; k++) {
    el.style.fontSize = `${size}px`;
    need = width();
    if (need <= avail) return;
    size = Math.floor((size - 0.2) * 10) / 10;
  }
}

/** 合わせたときのセルの中身と幅 (同じなら測り直さない) */
const fitted = new WeakMap<HTMLElement, { text: string; width: number }>();

function fitAndRemember(el: HTMLElement): void {
  fitCell(el);
  fitted.set(el, { text: el.textContent ?? "", width: el.getBoundingClientRect().width });
}

/**
 * 表のセルなど: 中身が入り切らなければ、font-size を下げてちょうど入り切るようにする。
 *
 * updated は、そのセルが変わっていなくても、表のコンポーネントを描き直すたびに全部のセルで呼ばれる。
 * 毎回合わせ直すと (大きさを戻す → 測る、をセルごとに繰り返すので、そのたびに配置の計算が走る)、
 * 100 行の前例の表では局面を 1 つ動かすだけで 100 回になり、← → を押しっぱなしにしたときにかくつく。
 * 中身もセルの幅も前と同じなら、何もしない (読むだけなら配置の計算は 1 回で済む)
 */
export const vFitText: Directive<HTMLElement> = {
  mounted(el) {
    fitAndRemember(el);
    // Web フォントを読み終える前に測ると、幅が違う
    if (document.fonts && document.fonts.status !== "loaded") void document.fonts.ready.then(() => fitAndRemember(el));
  },
  updated(el) {
    const last = fitted.get(el);
    if (last && last.text === (el.textContent ?? "") && last.width === el.getBoundingClientRect().width) return;
    fitAndRemember(el);
  },
};
