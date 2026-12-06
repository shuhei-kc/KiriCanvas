// コードから、公開用のリポジトリに入れない文書・非公開のリポジトリを指さない。
// 公開用のリポジトリには、作業用の文書 (docs/DESIGN.md など) とほかの非公開のリポジトリが無いので、
// コメントでそれらを指すと行き先の無い参照になる。説明が要るなら、その場に書く。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SELF = fileURLToPath(import.meta.url);

/** 指してはいけないもの (見つけ方と、何を指しているか) */
const FORBIDDEN: Array<[RegExp, string]> = [
  [/DESIGN(\.md|\s*\d)/, "docs/DESIGN.md"],
  [/ENGINE_PROTOCOL|決めてほしいこと/, "docs/ENGINE_PROTOCOL.md"],
  [/COLORS\.md/, "docs/COLORS.md"],
  [/shortcuts\.csv/, "docs/shortcuts.csv"],
  [/PUBLIC_README/, "docs/PUBLIC_README.md"],
  [/AGENTS\.md|CLAUDE\.md/, "AGENTS.md / CLAUDE.md"],
  [/backend\/server\.py|custom_engine\d*\/|booktree\.py/, "非公開のリポジトリのファイル"],
];

const DIRS = ["src", "src-tauri", "tests", "tools", "public", ".github"];
const ROOT_FILES = ["index.html", "package.json", "vite.config.ts", "vitest.config.ts", "tsconfig.json"];
const SKIP = new Set(["node_modules", "target", "gen", "icons", "fixtures"]);
const TEXT = new Set([".ts", ".vue", ".rs", ".css", ".html", ".json", ".toml", ".py", ".js", ".mjs", ".yml", ".yaml", ".txt", ".md"]);

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP.has(name)) walk(p, out);
    } else if (TEXT.has(extname(name)) && p !== SELF) out.push(p);
  }
}

describe("公開用のリポジトリに無いものを指していない", () => {
  it("src・src-tauri・tests・tools など", () => {
    const files: string[] = [];
    for (const d of DIRS) {
      try {
        walk(join(ROOT, d), files);
      } catch {
        // 無いフォルダは飛ばす
      }
    }
    files.push(...ROOT_FILES.map((f) => join(ROOT, f)));
    const hits: string[] = [];
    for (const f of files) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          for (const [re, what] of FORBIDDEN) if (re.test(line)) hits.push(`${relative(ROOT, f)}:${i + 1}: ${what}`);
        });
    }
    expect(files.length).toBeGreaterThan(50);
    expect(hits).toEqual([]);
  });
});
