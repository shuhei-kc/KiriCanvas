// 色の計算。同一局面のグループ色は OKLCH で彩度を固定し、色相を黄金角ずつ回す
// (HLS だと黄は明るく青は暗く見えて、グループごとの目立ち方が揃わないため)。
// 明るさは 2 段を交互に使う: 色相だけだと、近くに並んだグループ同士が似た色になる組が 2 割ほど出る
// (手元の定跡で実測。2 段にすると 1 割ほどに減る)。番号はグループが現れた順 (Session が持つ)。

function oklchToHex(l: number, c: number, hueDeg: number): string {
  const h = (hueDeg * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
  return (
    "#" +
    lin
      .map((x) => {
        const v = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
        return Math.round(Math.min(1, Math.max(0, v)) * 255)
          .toString(16)
          .padStart(2, "0");
      })
      .join("")
  );
}

const GOLDEN_ANGLE = 137.50776;
/** 選択 (ピンク) と同一局面の選択中 (金) に近い色相は使わない: [中心, 半幅] */
const AVOID: Array<[number, number]> = [
  [0, 40],
  [85, 18],
];

/**
 * 使った番号の分だけ覚える: 大きな定跡ではグループが数十万あり、0 番から順に全部作ると、
 * 番号の大きいグループを初めて描くときに一瞬止まる
 */
const cache = new Map<number, string>();

const near = (hue: number, [center, width]: [number, number]) =>
  Math.min(Math.abs(hue - center), 360 - Math.abs(hue - center)) < width;

const LIGHTNESS = [0.64, 0.78];

export function groupColor(index: number): string {
  let color = cache.get(index);
  if (color === undefined) {
    let hue = (220 + index * GOLDEN_ANGLE) % 360;
    for (let guard = 0; guard < 8 && AVOID.some((a) => near(hue, a)); guard++) hue = (hue + 37) % 360;
    color = oklchToHex(LIGHTNESS[index % LIGHTNESS.length], 0.12, hue);
    cache.set(index, color);
  }
  return color;
}

/** CSS 変数の値 (Canvas 描画で使う)。 */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
