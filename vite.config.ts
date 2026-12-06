import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import { thirdPartyLicenses } from "./tools/third-party-licenses";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

/** 組み立てたときのコミット (バージョン情報に出す。git が無い・リポジトリの外なら空) */
function commit(): string {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}

export default defineConfig({
  // 相対パスで組み立てる (どこに置いても開けるように)
  base: "./",
  // licenses/LICENSES.txt: 同梱した npm パッケージ (デスクトップ版のビルドなら Rust のクレートも) のライセンス
  plugins: [vue(), thirdPartyLicenses()],
  build: { outDir: "dist", target: "es2022" },
  // src/platform/buildInfo.ts が読む
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_COMMIT__: JSON.stringify(commit()),
    __APP_BUILT__: JSON.stringify(new Date().toISOString().slice(0, 10)),
  },
});
