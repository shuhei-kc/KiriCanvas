// 画面内の確認ダイアログ (window.confirm はブラウザごとに見た目が違い、埋め込まれた枠の中では使えないこともあるため、常にこれを使う)。

import { reactive } from "vue";

export const confirmState = reactive<{ message: string; ok: string; resolve: ((v: boolean) => void) | null }>({
  message: "",
  ok: "OK",
  resolve: null,
});

export function askConfirm(message: string, ok = "OK"): Promise<boolean> {
  confirmState.resolve?.(false);
  return new Promise((resolve) => {
    confirmState.message = message;
    confirmState.ok = ok;
    confirmState.resolve = resolve;
  });
}

export function answerConfirm(value: boolean): void {
  const r = confirmState.resolve;
  confirmState.resolve = null;
  confirmState.message = "";
  r?.(value);
}
