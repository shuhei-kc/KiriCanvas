// 成・不成の決め方 (選択肢は出さない)。上から順に当てはめる:
//   1. 片方しか合法でなければその手
//   2. 右クリック・右ボタンのドラッグなど、明示的に不成を指定したら不成
//   3. この局面の定跡に片方だけあれば定跡にある方
//   4. それ以外は成

export interface PromotionInput {
  canPromote: boolean;
  canStay: boolean;
  /** 不成を明示した (右ボタン) */
  explicitStay: boolean;
  /** 定跡にある手 */
  bookHasPromote: boolean;
  bookHasStay: boolean;
}

/** true = 成る, false = 成らない, null = どちらも指せない */
export function decidePromotion(o: PromotionInput): boolean | null {
  if (!o.canPromote && !o.canStay) return null;
  if (!o.canPromote) return false;
  if (!o.canStay) return true;
  if (o.explicitStay) return false;
  if (o.bookHasPromote !== o.bookHasStay) return o.bookHasPromote;
  return true;
}
