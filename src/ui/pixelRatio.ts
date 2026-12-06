/** CSS寸法が同じでも、画面移動やブラウザーの拡大率変更で描画解像度は変わる。 */
export function watchPixelRatio(resize: () => void): () => void {
  let query: MediaQueryList;
  const changed = () => {
    query.removeEventListener("change", changed);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    query.addEventListener("change", changed);
    resize();
  };
  query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}
