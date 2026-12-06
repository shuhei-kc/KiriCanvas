// 配布物に同梱するライセンスの一覧 (licenses/LICENSES.txt) を作る。
//
// - 画面 (JS): ビルドで実際にバンドルに入った npm パッケージ (Vite のプラグインとして、vite.config.ts から使う)
// - デスクトップ版 (Rust): 実行ファイルにリンクされるクレート (Tauri のビルドのときだけ。TAURI_ENV_TARGET_TRIPLE の対象で
//   `cargo metadata` を引き、ビルド用・テスト用の依存と proc-macro は除く)
// - 同梱のフォント (public/licenses/ の OFL) と、KiriCanvas 自身のライセンス
//
// パッケージに入っているライセンスのファイル (LICENSE* / COPYING* / NOTICE* など) をそのまま載せる。
// ファイルが無いものは、ライセンスの式から 1 つ選び、SPDX の本文 (tools/license-texts/) に著作者を入れて載せる。
// どちらも用意できないものがあればエラーにする (表示の無いまま配らない)。
//
//   npx tsx tools/third-party-licenses.ts rust [--target <triple>]   Rust の分を標準出力に出す (確かめる用)

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Plugin } from "vite";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEXTS = join(ROOT, "tools", "license-texts");

export interface Notice {
  name: string;
  version: string;
  /** SPDX の式 (package.json の license / Cargo.toml の license) */
  license: string;
  /** ソースの入手先 */
  source: string;
  /** 載せる本文 (ファイル名と中身)。同じ本文のものはまとめて出す */
  texts: Array<{ file: string; text: string }>;
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense|copyright)/i;

const normalize = (s: string) =>
  s
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();

/**
 * ビルドの道具 (vite など) の LICENSE には、その道具自身に同梱した依存のライセンスが続く。
 * それらは KiriCanvas のバンドルには入らないので、道具自身の分だけを載せる。
 */
const ownPart = (text: string) => text.split(/\n#+ Licenses of bundled dependencies/i)[0].trim();

/** パッケージのフォルダにあるライセンスのファイル (直下だけ。名前の順) */
export function licenseFiles(dir: string, extra: string[] = []): Array<{ file: string; text: string }> {
  const names = new Set(extra);
  for (const f of readdirSync(dir)) if (LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile()) names.add(f);
  return [...names].sort().map((f) => ({ file: f, text: ownPart(normalize(readFileSync(join(dir, f), "utf8"))) }));
}

/** ファイルが無いときに使う SPDX の本文。式から 1 つ選ぶ (選べるなら MIT) */
const FALLBACKS = ["MIT", "Apache-2.0", "BSD-3-Clause", "Zlib", "ISC", "MPL-2.0"];

export function fallbackText(license: string, holders: string): { file: string; text: string } | null {
  const ids = license.split(/\s+OR\s+|\//).map((s) => s.replace(/[()]/g, "").trim());
  // AND を含む式は 1 つを選べないので、ファイルが無ければ扱わない
  if (/\bAND\b/.test(license)) return null;
  const id = FALLBACKS.find((f) => ids.includes(f));
  if (!id) return null;
  let text = normalize(readFileSync(join(TEXTS, `${id}.txt`), "utf8"));
  const copyright = `Copyright (c) ${holders}`;
  if (/^Copyright.*<(year|owner|copyright holders)>.*$/m.test(text)) text = text.replace(/^Copyright.*<(year|owner|copyright holders)>.*$/m, copyright);
  else if (id === "Zlib") text = `${copyright}\n\n${text}`;
  return { file: `${id} (SPDX の本文。パッケージにファイルが無いため)`, text };
}

// ---- npm ------------------------------------------------------------------

/** バンドルのモジュール ID → 属する npm パッケージの名前 (自分のソースなら null) */
export function packageOfModule(id: string): string | null {
  const clean = id.replace(/^\0/, "").replace(/\?.*$/, "").replace(/\\/g, "/");
  const nm = clean.lastIndexOf("/node_modules/");
  if (nm >= 0) {
    const rest = clean.slice(nm + "/node_modules/".length).split("/");
    return rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  }
  // ビルドの道具が差し込む小さな補助コード
  if (clean.startsWith("vite/")) return "vite";
  if (clean.startsWith("rolldown/")) return "rolldown";
  if (clean.startsWith("plugin-vue:")) return "@vitejs/plugin-vue";
  return null;
}

function packageDir(name: string): string {
  // exports で package.json を出していないパッケージもあるので、node_modules を直接見る
  for (let dir = ROOT; ; dir = dirname(dir)) {
    const p = join(dir, "node_modules", name);
    if (existsSync(join(p, "package.json"))) return p;
    if (dirname(dir) === dir) throw new Error(`npm パッケージが見つかりません: ${name}`);
  }
}

export function npmNotice(name: string): Notice {
  const dir = packageDir(name);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    version: string;
    license?: string;
    author?: string | { name: string };
    repository?: string | { url: string };
  };
  const license = pkg.license ?? "";
  const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
  let texts = licenseFiles(dir);
  if (!texts.length) {
    const f = fallbackText(license, author ?? `the ${name} authors`);
    if (f) texts = [f];
  }
  const page = `https://www.npmjs.com/package/${name}/v/${pkg.version}`;
  const home = repo?.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "");
  return { name, version: pkg.version, license, source: home ? `${page} (${home})` : page, texts };
}

// ---- Rust -----------------------------------------------------------------

interface CargoPackage {
  id: string;
  name: string;
  version: string;
  license: string | null;
  license_file: string | null;
  repository: string | null;
  authors: string[];
  manifest_path: string;
  targets: Array<{ kind: string[] }>;
}
interface CargoMetadata {
  packages: CargoPackage[];
  workspace_members: string[];
  resolve: { root: string | null; nodes: Array<{ id: string; deps: Array<{ pkg: string; dep_kinds: Array<{ kind: string | null }> }> }> };
}

/** 実行ファイルにリンクされるクレート (target の分だけ。ワークスペースの自分のクレートは除く) */
export function rustNotices(target: string): Notice[] {
  const json = execFileSync(
    "cargo",
    ["metadata", "--format-version", "1", "--locked", "--filter-platform", target, "--manifest-path", join(ROOT, "src-tauri", "Cargo.toml")],
    { cwd: ROOT, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" },
  );
  const meta = JSON.parse(json) as CargoMetadata;
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const workspace = new Set(meta.workspace_members);
  const root = meta.packages.find((p) => p.name === "kiricanvas" && workspace.has(p.id));
  if (!root) throw new Error("src-tauri のクレート kiricanvas が見つかりません");
  const seen = new Set<string>();
  const stack = [root.id];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      // ふつうの依存だけ (build-dependencies・dev-dependencies は実行ファイルに入らない)
      if (!dep.dep_kinds.some((k) => k.kind === null)) continue;
      // proc-macro はコンパイルのときに動くだけで、実行ファイルに入らない
      if (byId.get(dep.pkg)!.targets.some((t) => t.kind.includes("proc-macro"))) continue;
      stack.push(dep.pkg);
    }
  }
  const out: Notice[] = [];
  for (const id of seen) {
    if (workspace.has(id)) continue;
    const p = byId.get(id)!;
    const dir = dirname(p.manifest_path);
    const license = p.license ?? (p.license_file ? `ファイル ${p.license_file}` : "");
    let texts = licenseFiles(dir, p.license_file && existsSync(join(dir, p.license_file)) ? [p.license_file] : []);
    if (!texts.length) {
      const holders = p.authors.length ? p.authors.map((a) => a.replace(/\s*<[^>]*>/, "")).join(", ") : `the ${p.name} developers`;
      const f = fallbackText(p.license ?? "", holders);
      if (f) texts = [f];
    }
    out.push({ name: p.name, version: p.version, license, source: `https://crates.io/crates/${p.name}/${p.version}${p.repository ? ` (${p.repository})` : ""}`, texts });
  }
  return out;
}

// ---- 書き出し --------------------------------------------------------------

const RULE = "=".repeat(78);
const SUB = "-".repeat(78);

/**
 * 一覧 (名前・版・ライセンス・ソースの入手先) のあとに、本文を 1 つずつ出す。
 * 同じ本文 (空白の違いは無視) は 1 回だけ出し、それを含むパッケージを添える。
 */
export function renderNotices(title: string, notices: Notice[]): string {
  const missing = notices.filter((n) => !n.texts.length);
  if (missing.length) throw new Error(`ライセンスの本文を用意できないパッケージがあります: ${missing.map((n) => `${n.name} ${n.version} (${n.license || "記載なし"})`).join(", ")}`);
  const sorted = [...notices].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, "en", { numeric: true }));
  const texts = new Map<string, { text: string; files: Set<string>; users: string[] }>();
  for (const n of sorted) {
    for (const t of n.texts) {
      const key = t.text.replace(/\s+/g, " ");
      const e = texts.get(key) ?? { text: t.text, files: new Set<string>(), users: [] };
      e.files.add(t.file);
      e.users.push(`${n.name} ${n.version}`);
      texts.set(key, e);
    }
  }
  const list = sorted.map((n) => `${n.name} ${n.version}  [${n.license}]  ${n.source}`).join("\n");
  const bodies = [...texts.values()].map((e) => `${SUB}\n${[...e.files].join(" / ")}: ${e.users.join(", ")}\n${SUB}\n\n${e.text}`);
  return [`${RULE}\n${title} (${notices.length})\n${RULE}\n\n${list}`, ...bodies].join("\n\n");
}

export function renderAll(npm: Notice[], rust: { target: string; notices: Notice[] } | null): string {
  const own = normalize(readFileSync(join(ROOT, "LICENSE"), "utf8"));
  const fontDir = join(ROOT, "public", "licenses");
  const fonts = readdirSync(fontDir)
    .filter((f) => /^OFL-.*\.txt$/.test(f))
    .sort()
    .map((f) => `--- ${f}\n\n${normalize(readFileSync(join(fontDir, f), "utf8"))}`)
    .join("\n\n");
  return [
    "KiriCanvas と、同梱しているソフトウェア・フォントのライセンス",
    `${RULE}\nKiriCanvas\n${RULE}\n\n${own}`,
    `${RULE}\nフォント\n${RULE}\n\nUI フォント: BIZ UDゴシック © The BIZ UDGothic Project Authors (SIL Open Font License 1.1。サブセット化して同梱)\n` +
      `駒の文字: 佑字朴 (Yuji Boku) © The Yuji Project Authors, SIL Open Font License 1.1 (駒の画像に使った。フォントは同梱していない)\n\n${fonts}`,
    renderNotices("画面 (JavaScript) に含むパッケージ", npm),
    ...(rust ? [renderNotices(`デスクトップ版 (Rust, ${rust.target}) に含むクレート`, rust.notices)] : []),
  ].join("\n\n") + "\n";
}

/** Vite のプラグイン: ビルドのときに licenses/LICENSES.txt を書く */
export function thirdPartyLicenses(): Plugin {
  return {
    name: "kiricanvas-third-party-licenses",
    apply: "build",
    generateBundle(_options, bundle) {
      // 読み込んだモジュールと、出力に入ったモジュール (道具が差し込む補助コードは後者にだけ出る)
      const ids = new Set(this.getModuleIds());
      for (const out of Object.values(bundle)) if (out.type === "chunk") for (const id of out.moduleIds) ids.add(id);
      const names = new Set<string>();
      for (const id of ids) {
        const name = packageOfModule(id);
        if (name) names.add(name);
      }
      const target = process.env.TAURI_ENV_TARGET_TRIPLE;
      const text = renderAll(
        [...names].map(npmNotice),
        target ? { target, notices: rustNotices(target) } : null,
      );
      this.emitFile({ type: "asset", fileName: "licenses/LICENSES.txt", source: text });
    },
  };
}

// ---- コマンドとして ---------------------------------------------------------

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "rust") {
    console.error("使い方: npx tsx tools/third-party-licenses.ts rust [--target <triple>]");
    process.exit(2);
  }
  const i = rest.indexOf("--target");
  const host = /^host: (.+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
  const target = i >= 0 ? rest[i + 1] : host!;
  process.stdout.write(renderNotices(`デスクトップ版 (Rust, ${target}) に含むクレート`, rustNotices(target)) + "\n");
}
