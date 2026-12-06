// このビルドの情報 (バージョン情報の窓に出す)。値は vite.config.ts が組み立てるときに埋める。
// テストなど、埋められていない所では空になる。

declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;
declare const __APP_BUILT__: string;

export const buildInfo = {
  /** package.json の version */
  version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "",
  /** 組み立てたときの git のコミット (短い形。git が無ければ空) */
  commit: typeof __APP_COMMIT__ === "string" ? __APP_COMMIT__ : "",
  /** 組み立てた日 (YYYY-MM-DD) */
  built: typeof __APP_BUILT__ === "string" ? __APP_BUILT__ : "",
};
