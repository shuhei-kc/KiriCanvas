// 前例の対局者名の検索式 (KiriCompass の kifudb/query.py _name_query_condition と同じ記法)。
//
// - スペース = かつ、大文字の OR または `|` = または (かつ が強い: OR で区切った塊ごとに かつ を見る)
// - `-語` = 除く。`b:語` = 先手の名前だけ、`w:語` = 後手の名前だけ (大文字の B: / W: も同じ。除くときは `-b:語`)
// - 各語は名前への部分一致 (英字の大文字・小文字は区別しない)。`b:` だけで名前の無い語は、ただの文字列 `b:`
//
// 絞り込みそのものは取り先がする (478shogi API は q を KiriCompass に渡す。手元の DB は src-tauri/src/kc2.rs)。
// ここでは札の文字と、先後反転したときの読み替えだけ。

export interface NameTerm {
  /** 除く */
  negate: boolean;
  /** b = 先手だけ、w = 後手だけ、"" = どちらか */
  side: "b" | "w" | "";
  text: string;
}

/** 語に分ける (KC2 と同じ: `|` を OR にしてから空白で区切る)。OR は "OR" のまま残す */
export const nameTokens = (q: string): string[] => q.replace(/\|/g, " OR ").split(/\s+/).filter(Boolean);

export function nameTerm(token: string): NameTerm {
  const negate = token.length > 1 && token.startsWith("-");
  const body = negate ? token.slice(1) : token;
  const s = body.length > 2 && body[1] === ":" ? body[0].toLowerCase() : "";
  if (s === "b" || s === "w") return { negate, side: s, text: body.slice(2) };
  return { negate, side: "", text: body };
}

/** OR で区切った塊 (空の塊は捨てる。KC2 と同じ) */
export function nameGroups(q: string): NameTerm[][] {
  const groups: NameTerm[][] = [[]];
  for (const t of nameTokens(q)) {
    if (t === "OR") {
      if (groups[groups.length - 1].length) groups.push([]);
    } else groups[groups.length - 1].push(nameTerm(t));
  }
  return groups.filter((g) => g.length);
}

/** 札に出す文字 (b:Frieren → 先手 Frieren、-w:X → 後手 X 以外、OR → または)。読める形にするだけで意味は変えない */
export function nameQueryLabel(q: string): string {
  return nameTokens(q)
    .map((t) => {
      if (t === "OR") return "または";
      const term = nameTerm(t);
      const label = term.side === "b" ? `先手 ${term.text}` : term.side === "w" ? `後手 ${term.text}` : term.text;
      return term.negate ? `${label} 以外` : label;
    })
    .join(" ");
}

/**
 * 先後反転した局面を引くときの検索式。反転して引いた前例は先手・後手を入れ替えて出すので、
 * 画面の「先手 X」は引く局面では後手の X (b: と w: を入れ替える)。どちらか (接頭辞なし) はそのまま。
 */
export function flipNameQuery(q: string): string {
  return nameTokens(q)
    .map((t) => {
      if (t === "OR") return t;
      const term = nameTerm(t);
      if (!term.side) return t;
      return `${term.negate ? "-" : ""}${term.side === "b" ? "w" : "b"}:${term.text}`;
    })
    .join(" ");
}
