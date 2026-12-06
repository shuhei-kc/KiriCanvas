// .sbk の互換性確認キット。ShogiGUI のある Windows で使う手順は docs/SHOGIGUI_CHECK.md。
//
//   npx tsx tools/sbk-kit.ts make <元の.sbk> <出力フォルダ>   確認用の .sbk と手順書を作る
//   npx tsx tools/sbk-kit.ts verify <manifest.json> <.sbk>     手順書の期待値と照合する
//   npx tsx tools/sbk-kit.ts diff <a.sbk> <b.sbk> [--keys] [--order]  中身の違いを局面ごとに出す
//   npx tsx tools/sbk-kit.ts dump <.sbk> [--usi "position ..."] [--nondefault]

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Position, exportKIF } from "tsshogi";
import { Book } from "../src/core/book/book";
import {
  AddLine,
  DeleteMove,
  History,
  ReorderMove,
  SetComment,
  SetEvals,
  SetHeader,
  SetBodies,
  SetMoveProps,
  SetRule,
  isLegalMove,
} from "../src/core/book/commands";
import { type BookPath, pathToJapaneseMoves, pathToRecord, pathToUsi, resolvePath } from "../src/core/book/path";
import { bookToSbk } from "../src/core/book/toSbk";
import { type SbkEval, type SbkFile, decodeEval, decodeSbk, encodeSbk } from "../src/core/sbk/codec";
import { diffSummaries, summarize } from "../src/core/sbk/inspect";

const MARK_LABEL = ["なし", "絶対手 (Forced)", "好手 (Good)", "疑問手 (Bad)", "悪手 (Blunder)"];

interface ExpectedMove {
  usi: string;
  ja: string;
  weight: number;
  mark: number;
}

interface Check {
  id: string;
  title: string;
  /** この局面までの手順 (USI)。ShogiGUI では kif を貼り付けて辿る */
  usi: string;
  kif: string;
  expect: {
    /** この順で並んでいること (order: true のとき) / 含まれていること */
    moves?: ExpectedMove[];
    order?: boolean;
    absent?: string[];
    comment?: string;
    evals?: Array<Omit<SbkEval, "nodes"> & { nodes: string }>;
  };
  note?: string;
}

interface Variant {
  file: string;
  title: string;
  checks: Check[];
}

interface Manifest {
  source: string;
  sourceSha256: string;
  variants: Variant[];
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parsePositionCommand(text: string): BookPath {
  const t = text.trim().split(/\s+/);
  let i = t[0] === "position" ? 1 : 0;
  let rootSfen: string;
  if (t[i] === "startpos") {
    rootSfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1";
    i++;
  } else if (t[i] === "sfen") {
    rootSfen = t.slice(i + 1, i + 5).join(" ");
    i += 5;
  } else {
    throw new Error(`USI の position コマンドではありません: ${text}`);
  }
  const moves = t[i] === "moves" ? t.slice(i + 1) : [];
  return { rootSfen, moves };
}

function japaneseMove(path: BookPath, usi: string): string {
  return pathToJapaneseMoves({ rootSfen: path.rootSfen, moves: [...path.moves, usi] }, path.moves.length);
}

function expectedMoves(book: Book, state: number, path: BookPath): ExpectedMove[] {
  return book.moves(state).map((m, i) => {
    const usi = book.usiOf(state, i);
    return { usi, ja: japaneseMove(path, usi), weight: m.weight, mark: m.mark };
  });
}

function evalJson(e: SbkEval) {
  return { ...e, nodes: e.nodes.toString() };
}

/** 手順の局面にある定跡手・コメント・評価値をそのまま期待値にする。 */
function checkAt(book: Book, id: string, title: string, path: BookPath, extra: Partial<Check["expect"]> = {}, note?: string): Check {
  const r = resolvePath(book, path);
  if (!r.complete) throw new Error(`手順を辿れません (${id}): ${path.moves.join(" ")}`);
  const state = r.states.at(-1)!;
  const kif = exportKIF(pathToRecord(path));
  return {
    id,
    title,
    usi: pathToUsi(path),
    kif,
    expect: {
      moves: expectedMoves(book, state, path),
      comment: book.comment(state) ?? "",
      evals: book.evalsRaw(state).map(decodeEval).map(evalJson),
      ...extra,
    },
    note,
  };
}

/** 本線 (各局面の先頭の手) を n 手辿った手順。 */
function mainLine(book: Book, root: number, n: number): string[] {
  const moves: string[] = [];
  let s = root;
  for (let i = 0; i < n && book.moveCount(s) > 0; i++) {
    moves.push(book.usiOf(s, 0));
    s = book.nextOf(s, 0);
    if (s < 0) break;
  }
  return moves;
}

/** 合流 (2 つ以上の手から入る局面) を探す。子のある局面を選ぶ。 */
function findTransposition(book: Book, root: number): { parents: Array<{ state: number; usi: string }>; target: number } | null {
  const incoming = new Map<number, Array<{ state: number; usi: string }>>();
  const seen = new Uint8Array(book.stateCount);
  const queue = [root];
  seen[root] = 1;
  while (queue.length) {
    const s = queue.shift()!;
    for (let i = 0; i < book.moveCount(s); i++) {
      const t = book.nextOf(s, i);
      if (t < 0) continue;
      const list = incoming.get(t) ?? [];
      list.push({ state: s, usi: book.usiOf(s, i) });
      incoming.set(t, list);
      if (!seen[t]) {
        seen[t] = 1;
        queue.push(t);
      }
    }
  }
  for (const [t, parents] of incoming) if (parents.length >= 2 && book.moveCount(t) > 0) return { parents, target: t };
  return null;
}

/** 2 手以上ある局面を幅優先の順に (ルートは除く)。 */
function branchingStates(book: Book, root: number): Array<{ state: number; path: string[] }> {
  const out: Array<{ state: number; path: string[] }> = [];
  const queue: Array<{ s: number; path: string[] }> = [{ s: root, path: [] }];
  const seen = new Set([root]);
  while (queue.length && out.length < 2) {
    const { s, path } = queue.shift()!;
    if (s !== root && book.moveCount(s) >= 2) out.push({ state: s, path });
    for (let i = 0; i < book.moveCount(s); i++) {
      const t = book.nextOf(s, i);
      if (t >= 0 && !seen.has(t)) {
        seen.add(t);
        queue.push({ s: t, path: [...path, book.usiOf(s, i)] });
      }
    }
  }
  return out;
}

/** ルートからその局面までの手順 (幅優先で最短)。 */
function pathTo(book: Book, root: number, target: number, avoid?: { state: number; usi: string }): string[] {
  const prev = new Map<number, { state: number; usi: string }>();
  const queue = [root];
  const seen = new Set([root]);
  while (queue.length) {
    const s = queue.shift()!;
    if (s === target) break;
    for (let i = 0; i < book.moveCount(s); i++) {
      const t = book.nextOf(s, i);
      const usi = book.usiOf(s, i);
      if (t < 0 || seen.has(t)) continue;
      if (avoid && avoid.state === s && avoid.usi === usi) continue;
      seen.add(t);
      prev.set(t, { state: s, usi });
      queue.push(t);
    }
  }
  const out: string[] = [];
  let cur = target;
  while (cur !== root) {
    const p = prev.get(cur);
    if (!p) throw new Error("経路が見つかりません");
    out.push(p.usi);
    cur = p.state;
  }
  return out.reverse();
}

function zeroKeys(file: SbkFile): SbkFile {
  return {
    ...file,
    boardKeyLo: new Uint32Array(file.stateCount),
    boardKeyHi: new Uint32Array(file.stateCount),
    handKey: new Uint32Array(file.stateCount),
    rawSource: undefined,
  };
}

/** ルート (平手) から新しい手を足す。毎手、合法でまだ定跡にない手を候補から選ぶ。 */
function newLine(book: Book, root: number, length: number): string[] {
  const prefs = ["5g5f", "5c5d", "5i5h", "5a5b", "6g6f", "6c6d", "4g4f", "4c4d", "1g1f", "1c1d", "9g9f", "9c9d"];
  const moves: string[] = [];
  let s = root;
  let sfen = book.sfenOf(root);
  for (let i = 0; i < length; i++) {
    const m = prefs.find((u) => (s < 0 || book.findMove(s, u) < 0) && isLegalMove(sfen, u) && !moves.includes(u));
    if (!m) break;
    moves.push(m);
    const position = Position.newBySFEN(`${sfen} 1`)!;
    position.doMove(position.createMoveByUSI(m)!);
    sfen = position.sfen.split(" ").slice(0, 3).join(" ");
    s = book.findStateBySfen(sfen); // まだ無ければ -1 (以降の findMove は常に -1)
  }
  return moves;
}

function applyEdits(book: Book): Check[] {
  const history = new History(book);
  const root = book.roots[0];
  const rootPath: BookPath = { rootSfen: book.rootSfen.get(root)!, moves: [] };
  const checks: Check[] = [];
  const main = mainLine(book, root, 6);
  const stateOn = (moves: string[]) => resolvePath(book, { ...rootPath, moves }).states.at(-1)!;

  // E1: 新しい局面を作る (ハッシュは 0 になる)
  const line = newLine(book, root, 4);
  const added = history.run(new AddLine(root, line));
  history.run(new SetComment(added.states.at(-1)!, "KiriCanvas で追加した局面です"));

  // E2: 重み (5 と 0 = 無効)。0 は 2 手以上ある局面の最後の手に付ける
  history.run(new SetMoveProps(root, main[0], { weight: 5 }));
  const branches = branchingStates(book, root);
  const w0 = branches[0];
  if (w0) history.run(new SetMoveProps(w0.state, book.usiOf(w0.state, book.moveCount(w0.state) - 1), { weight: 0 }));

  // E3: 評価記号 (本線の 2〜5 手目に 1〜4)
  for (let i = 1; i <= 4 && i < main.length; i++) {
    history.run(new SetMoveProps(stateOn(main.slice(0, i)), main[i], { mark: i }));
  }

  // E4: コメント (改行・強調記法・半角全角)
  history.run(new SetComment(stateOn(main.slice(0, 2)), "角換わり\n**強調**のテスト\n3行目"));
  history.run(new SetComment(stateOn(main.slice(0, 3)), "ASCII and 日本語 (半角/全角)"));

  // E5: 評価値 (先手番と後手番の局面に 1 件ずつ)
  history.run(
    new SetEvals(stateOn(main.slice(0, 4)), [
      { value: 123, depth: 20, selDepth: 30, nodes: 1000000n, variation: "2g2f 8c8d", engineName: "KiriCanvasTest" },
    ]),
  );
  history.run(
    new SetEvals(stateOn(main.slice(0, 5)), [
      { value: -456, depth: 21, selDepth: 31, nodes: 2000000n, variation: "", engineName: "KiriCanvasTest" },
    ]),
  );

  // E6: 並べ替え (2 手以上ある局面で、最後の手を先頭へ。E2 とは別の局面を使う)
  const reorderAt = branches[1] ?? branches[0];
  let reordered: { path: string[] } | null = null;
  if (reorderAt) {
    history.run(new ReorderMove(reorderAt.state, book.usiOf(reorderAt.state, book.moveCount(reorderAt.state) - 1), 0));
    reordered = { path: reorderAt.path };
  }

  // E7: 合流している枝を 1 本消す (続きは別の手順から残る)
  const trans = findTransposition(book, root);
  let deleted: { parentPath: string[]; usi: string; otherPath: string[] } | null = null;
  if (trans) {
    const victim = trans.parents[trans.parents.length - 1];
    const parentPath = pathTo(book, root, victim.state);
    const otherPath = pathTo(book, root, trans.target, victim);
    history.run(new DeleteMove(victim.state, victim.usi));
    deleted = { parentPath, usi: victim.usi, otherPath };
  }

  // E8: 作者・説明
  history.run(new SetHeader({ author: "KiriCanvas 互換テスト", description: "テスト用の定跡" }));

  // 期待値
  checks.push(checkAt(book, "E1-root", "開始局面に新しい手が増えている (重み 5 の手も確認)", rootPath));
  for (let i = 1; i <= line.length; i++) {
    checks.push(
      checkAt(book, `E1-new-${i}`, `新しく作った局面 (${i} 手目まで)。ハッシュ 0 の局面でも定跡手が出るか`, { ...rootPath, moves: line.slice(0, i) }),
    );
  }
  if (w0) checks.push(checkAt(book, "E2-weight0", "重み 0 (無効) の手がある局面", { ...rootPath, moves: w0.path }));
  for (let i = 1; i <= 4 && i < main.length; i++) {
    checks.push(checkAt(book, `E3-mark${i}`, `評価記号 ${MARK_LABEL[i]}`, { ...rootPath, moves: main.slice(0, i) }));
  }
  checks.push(checkAt(book, "E4-comment1", "局面コメント (改行・**強調**)", { ...rootPath, moves: main.slice(0, 2) }));
  checks.push(checkAt(book, "E4-comment2", "局面コメント (半角と全角)", { ...rootPath, moves: main.slice(0, 3) }));
  checks.push(
    checkAt(book, "E5-eval-a", "評価値 +123 (この局面の手番から見た値か、先手から見た値かを記録)", { ...rootPath, moves: main.slice(0, 4) }),
  );
  checks.push(
    checkAt(book, "E5-eval-b", "評価値 -456 (同上。手番が E5-eval-a と逆の局面)", { ...rootPath, moves: main.slice(0, 5) }),
  );
  if (reordered) {
    checks.push(checkAt(book, "E6-order", "定跡手の並び順 (最後の手を先頭に移した)", { ...rootPath, moves: reordered.path }, { order: true }));
  }
  if (deleted) {
    checks.push(
      checkAt(book, "E7-deleted", `合流していた手 ${deleted.usi} を消した局面`, { ...rootPath, moves: deleted.parentPath }, { absent: [deleted.usi] }),
    );
    checks.push(
      checkAt(book, "E7-kept", "消した手の先の局面に、別の手順から着く。定跡手が残っているか", { ...rootPath, moves: deleted.otherPath }),
    );
  }
  return checks;
}

export function make(sourcePath: string, outDir: string): void {
  mkdirSync(outDir, { recursive: true });
  const bytes = new Uint8Array(readFileSync(sourcePath));
  const original = decodeSbk(bytes);
  const variants: Variant[] = [];
  const write = (file: string, data: Uint8Array) => writeFileSync(join(outDir, file), data);

  // 00: 読み込んでそのまま書いたもの (元とバイト単位で同じはず)
  const identity = encodeSbk(bookToSbk(Book.fromSbk(original)).file);
  if (sha256(identity) !== sha256(bytes)) throw new Error("読み込んで書き戻した結果が元のファイルと一致しません");
  write("00_identity.sbk", identity);
  const book0 = Book.fromSbk(original);
  const root0 = book0.roots[0];
  const path0: BookPath = { rootSfen: book0.rootSfen.get(root0)!, moves: [] };
  const main0 = mainLine(book0, root0, 3);
  variants.push({
    file: "00_identity.sbk",
    title: "元のファイルを KiriCanvas で読んで書き戻したもの (元とバイト単位で同じ)",
    checks: [checkAt(book0, "V0-root", "開始局面の定跡手", path0), checkAt(book0, "V0-main3", "本線 3 手目の局面", { ...path0, moves: main0 })],
  });

  // 01: 全局面のハッシュを 0 にしたもの
  write("01_zero_keys.sbk", encodeSbk(zeroKeys(original)));
  const trans = findTransposition(book0, root0);
  const zeroChecks = [checkAt(book0, "V1-root", "開始局面の定跡手", path0), checkAt(book0, "V1-main3", "本線 3 手目の局面", { ...path0, moves: main0 })];
  if (trans) {
    const a = pathTo(book0, root0, trans.target);
    zeroChecks.push(checkAt(book0, "V1-transposition", "合流局面 (手順を変えて着いても定跡手が出るか)", { ...path0, moves: a }));
    // a の最後の枝を通らない、別の手順
    const lastParent = resolvePath(book0, { ...path0, moves: a.slice(0, -1) }).states.at(-1)!;
    try {
      const b = pathTo(book0, root0, trans.target, { state: lastParent, usi: a.at(-1)! });
      zeroChecks.push(checkAt(book0, "V1-transposition-2", "同じ合流局面に別の手順で", { ...path0, moves: b }));
    } catch {
      // 別の手順が無ければ省く
    }
  }
  variants.push({
    file: "01_zero_keys.sbk",
    title: "全局面の BoardKey / HandKey を 0 にしたもの (ShogiGUI が読み込み時にハッシュを計算し直すかを見る)",
    checks: zeroChecks,
  });

  // 02 / 03: 編集したもの (ハッシュは元のまま + 新しい局面だけ 0 / 全部 0)。
  // アプリの保存は 03 の形。02 は ShogiGUI が混在をどう扱うかを見るためだけに残す
  const edited = Book.fromSbk(decodeSbk(bytes));
  const checks = applyEdits(edited);
  const editedFile = bookToSbk(edited, { mixedKeys: true }).file;
  write("02_edited.sbk", encodeSbk(editedFile));
  write("03_edited_zero_keys.sbk", encodeSbk(bookToSbk(edited).file));
  variants.push({ file: "02_edited.sbk", title: "編集したもの (既存局面のハッシュは元のまま、新しい局面だけ 0。アプリの保存はこの形にしない)", checks });
  variants.push({ file: "03_edited_zero_keys.sbk", title: "02 と同じ編集で、全局面のハッシュを 0 にしたもの (アプリの保存と同じ形)", checks });

  // 04: 2 つ目のルート (角落ち、上手から)
  const second = Book.fromSbk(decodeSbk(bytes));
  const h = new History(second);
  const kakuochi = "lnsgkgsnl/1r7/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1";
  const r2 = second.addRootState(kakuochi);
  h.run(new AddLine(r2, ["3c3d", "7g7f", "4c4d"]));
  write("04_second_root.sbk", encodeSbk(bookToSbk(second).file));
  variants.push({
    file: "04_second_root.sbk",
    title: "ルートを 1 つ足したもの (角落ちの開始局面)",
    checks: [checkAt(second, "V4-root2", "角落ちの開始局面の定跡手", { rootSfen: kakuochi, moves: [] }), checkAt(second, "V4-root2-2", "角落ち 2 手目", { rootSfen: kakuochi, moves: ["3c3d", "7g7f"] })],
  });

  // 05: KiriCanvas の独自フィールド (本体の位置 9001、本体の方針 9000) を書いたもの
  const ext = Book.fromSbk(decodeSbk(bytes));
  const he = new History(ext);
  const t5 = findTransposition(ext, ext.roots[0]);
  const extChecks = [checkAt(ext, "V5-root", "開始局面の定跡手", { rootSfen: ext.rootSfen.get(ext.roots[0])!, moves: [] })];
  if (t5) {
    // 既定 (最も短い出現) でない方の親を本体にする
    const current = ext.bodyParent[t5.target];
    const other = t5.parents.find((p) => p.state !== current);
    if (other) he.run(new SetBodies([[t5.target, other.state]]));
    const a = pathTo(ext, ext.roots[0], t5.target);
    extChecks.push(checkAt(ext, "V5-transposition", "本体を移した合流局面 (定跡手が出るか)", { rootSfen: ext.rootSfen.get(ext.roots[0])!, moves: a }));
  }
  he.run(new SetRule("longest"));
  const extReport = bookToSbk(ext);
  write("05_kiricanvas_fields.sbk", encodeSbk(extReport.file));
  variants.push({
    file: "05_kiricanvas_fields.sbk",
    title: `KiriCanvas の独自フィールドを書いたもの (本体の位置 ${extReport.report.bodyExt} 局面、方針 = 最も長い出現)。ShogiGUI が読めるか、保存し直すと独自フィールドが残るかを見る`,
    checks: extChecks,
  });

  const manifest: Manifest = { source: basename(sourcePath), sourceSha256: sha256(bytes), variants };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(outDir, "checklist.md"), checklist(manifest));
  console.log(`作成しました: ${outDir}`);
  for (const v of variants) console.log(`  ${v.file}  確認 ${v.checks.length} 件`);
}

function checklist(m: Manifest): string {
  const lines = [
    `# ShogiGUI 確認チェックリスト`,
    "",
    `元ファイル: ${m.source} (sha256 ${m.sourceSha256.slice(0, 16)}…)`,
    "",
    "各ファイルを ShogiGUI で定跡として開き、局面まで進めて定跡の表示を確かめる。",
    "局面へは下の KIF を棋譜として貼り付けて、最後の手まで進める。",
    "結果は「一致 / 違う (何がどう表示されたか) / 表示されない」で記録する。",
    "",
  ];
  for (const v of m.variants) {
    lines.push(`## ${v.file}`, "", v.title, "");
    for (const c of v.checks) {
      lines.push(`### ${c.id}: ${c.title}`, "", "- [ ] 一致", "", "手順 (USI):", "", "```", c.usi, "```", "", "<details><summary>KIF</summary>", "", "```", c.kif.trim(), "```", "", "</details>", "");
      if (c.expect.moves) {
        lines.push(c.expect.order ? "定跡手 (この順に並ぶこと):" : "定跡手:", "");
        lines.push("| 手 | USI | 重み | 評価記号 |", "| --- | --- | --: | --- |");
        for (const mv of c.expect.moves) lines.push(`| ${mv.ja} | ${mv.usi} | ${mv.weight} | ${MARK_LABEL[mv.mark] ?? mv.mark} |`);
        lines.push("");
      }
      if (c.expect.absent?.length) lines.push(`表示されないこと: ${c.expect.absent.join(", ")}`, "");
      lines.push(`局面コメント: ${c.expect.comment ? "\n\n```\n" + c.expect.comment + "\n```" : "なし"}`, "");
      if (c.expect.evals?.length) {
        lines.push("評価値 (局面の解析結果):", "");
        for (const e of c.expect.evals) lines.push(`- 値 ${e.value} / 深さ ${e.depth} / 選択深さ ${e.selDepth} / ノード ${e.nodes} / 読み筋 "${e.variation}" / エンジン ${e.engineName ?? "(なし)"}`);
        lines.push("");
      }
      if (c.note) lines.push(c.note, "");
    }
  }
  return lines.join("\n");
}

export function verify(manifestPath: string, sbkPath: string): number {
  const manifest: Manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const book = Book.fromSbkBytes(new Uint8Array(readFileSync(sbkPath)));
  const target = basename(sbkPath);
  const variant =
    manifest.variants.find((v) => target.startsWith(v.file.replace(/\.sbk$/, ""))) ??
    (() => {
      throw new Error(`${target} に対応する確認項目が manifest にありません (ファイル名の先頭を ${manifest.variants.map((v) => v.file).join(" / ")} に合わせてください)`);
    })();
  let failed = 0;
  for (const c of variant.checks) {
    const problems: string[] = [];
    const path = parsePositionCommand(c.usi);
    const r = resolvePath(book, path);
    if (!r.complete) {
      problems.push("手順を辿れない (途中の定跡手が無い)");
    } else {
      const s = r.states.at(-1)!;
      const actual = book.moves(s).map((mv, i) => ({ usi: book.usiOf(s, i), weight: mv.weight, mark: mv.mark }));
      for (const e of c.expect.moves ?? []) {
        const a = actual.find((x) => x.usi === e.usi);
        if (!a) problems.push(`定跡手 ${e.ja} (${e.usi}) が無い`);
        else {
          if (a.weight !== e.weight) problems.push(`${e.ja} の重み ${a.weight} (期待 ${e.weight})`);
          if (a.mark !== e.mark) problems.push(`${e.ja} の評価記号 ${a.mark} (期待 ${e.mark})`);
        }
      }
      if (c.expect.moves && actual.length !== c.expect.moves.length) problems.push(`定跡手の数 ${actual.length} (期待 ${c.expect.moves.length})`);
      if (c.expect.order && c.expect.moves) {
        const want = c.expect.moves.map((x) => x.usi).join(" ");
        const got = actual.map((x) => x.usi).join(" ");
        if (want !== got) problems.push(`並び順 ${got} (期待 ${want})`);
      }
      for (const u of c.expect.absent ?? []) if (actual.some((x) => x.usi === u)) problems.push(`${u} が残っている`);
      if (c.expect.comment !== undefined && (book.comment(s) ?? "") !== c.expect.comment) {
        problems.push(`コメント ${JSON.stringify(book.comment(s) ?? "")} (期待 ${JSON.stringify(c.expect.comment)})`);
      }
      if (c.expect.evals) {
        const got = JSON.stringify(book.evalsRaw(s).map(decodeEval).map(evalJson));
        const want = JSON.stringify(c.expect.evals);
        if (got !== want) problems.push(`評価値 ${got} (期待 ${want})`);
      }
    }
    if (problems.length) {
      failed++;
      console.log(`NG ${c.id}: ${c.title}`);
      for (const p of problems) console.log(`   - ${p}`);
    } else {
      console.log(`OK ${c.id}: ${c.title}`);
    }
  }
  console.log(failed ? `${failed} 件が一致しませんでした` : "すべて一致しました");
  return failed ? 1 : 0;
}

function diff(aPath: string, bPath: string, flags: Set<string>): number {
  const a = summarize(decodeSbk(new Uint8Array(readFileSync(aPath))));
  const b = summarize(decodeSbk(new Uint8Array(readFileSync(bPath))));
  console.log(`${basename(aPath)}: 局面 ${a.stateCount} / 手 ${a.moveCount} / 辿れない局面 ${a.unreachable}`);
  console.log(`${basename(bPath)}: 局面 ${b.stateCount} / 手 ${b.moveCount} / 辿れない局面 ${b.unreachable}`);
  const lines = diffSummaries(a, b, { keys: flags.has("--keys"), order: flags.has("--order") });
  const limit = flags.has("--all") ? Infinity : 200;
  for (const l of lines.slice(0, limit)) console.log(l);
  if (lines.length > limit) console.log(`… ほか ${lines.length - limit} 件 (--all で全部)`);
  console.log(lines.length ? `違い ${lines.length} 件` : "中身は同じです");
  return lines.length ? 1 : 0;
}

function dump(path: string, args: string[]): void {
  const bytes = new Uint8Array(readFileSync(path));
  const file = decodeSbk(bytes);
  const book = Book.fromSbk(file);
  let roots = 0;
  let zeroKeys = 0;
  for (let s = 0; s < file.stateCount; s++) {
    if (file.positions.has(s)) roots++;
    if (file.boardKeyLo[s] === 0 && file.boardKeyHi[s] === 0 && file.handKey[s] === 0) zeroKeys++;
  }
  console.log(`ファイル: ${basename(path)} (${bytes.length} バイト, sha256 ${sha256(bytes).slice(0, 16)}…)`);
  console.log(`作者: ${JSON.stringify(file.author)} / 説明: ${JSON.stringify(file.description)}`);
  console.log(`局面 ${file.stateCount} / 手 ${file.moveCode.length} / ルート ${roots} / ハッシュ 0 の局面 ${zeroKeys}`);
  console.log(`コメントのある局面 ${file.comments.size} / 評価値のある局面 ${file.evals.size}`);
  console.log(`未知のフィールド: 局面 ${file.stateUnknown.size} / 指し手 ${file.moveUnknown.size} / トップレベル ${file.topBefore.length + file.topAfter.length - (file.author !== undefined ? 1 : 0) - (file.description !== undefined ? 1 : 0)}`);
  console.log(`読み込みの問題: ${book.loadIssues.length} / 同じ局面が別 ID: ${book.duplicateStates.size}`);
  const usiIndex = args.indexOf("--usi");
  const show = (s: number, label: string) => {
    const m = book.moves(s);
    console.log(`\n${label}\n  SFEN ${book.sfenOf(s)}  (ID ${s})`);
    const hex = (v: number) => (v >>> 0).toString(16).padStart(8, "0");
    const keys = s < file.stateCount ? `${hex(file.boardKeyHi[s])}${hex(file.boardKeyLo[s])} / ${hex(file.handKey[s])}` : "(新しい局面)";
    console.log(`  ハッシュ ${keys}  対局数 ${file.games[s]} 先手勝ち ${file.wonBlack[s]} 後手勝ち ${file.wonWhite[s]}`);
    if (book.comment(s)) console.log(`  コメント ${JSON.stringify(book.comment(s))}`);
    for (const e of book.evalsRaw(s).map(decodeEval)) console.log(`  評価値 ${JSON.stringify(evalJson(e))}`);
    m.forEach((mv, i) => console.log(`  ${book.usiOf(s, i).padEnd(6)} 重み ${mv.weight} 評価記号 ${mv.mark} 次局面 ${mv.next}`));
  };
  if (usiIndex >= 0) {
    const p = parsePositionCommand(args[usiIndex + 1]);
    const r = resolvePath(book, p);
    if (!r.states.length) console.log("開始局面が定跡にありません");
    else show(r.states.at(-1)!, r.complete ? "指定の局面" : `指定の手順は ${r.states.length - 1} 手目までしか辿れません`);
  }
  if (args.includes("--nondefault")) {
    // ShogiGUI で編集した後に、何がどのフィールドに入ったかを見る用
    let shown = 0;
    for (let s = 0; s < file.stateCount && shown < 200; s++) {
      if (!book.isKnown(s)) continue;
      const odd =
        book.comment(s) ||
        book.evalsRaw(s).length ||
        file.games[s] !== 1 ||
        file.wonBlack[s] ||
        file.wonWhite[s] ||
        book.moves(s).some((mv) => mv.weight !== 1 || mv.mark !== 0);
      if (odd) {
        show(s, "既定値でない項目のある局面");
        shown++;
      }
    }
  }
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const args = rest.filter((a) => !a.startsWith("--"));
  switch (cmd) {
    case "make":
      make(args[0], args[1]);
      return 0;
    case "verify":
      return verify(args[0], args[1]);
    case "diff":
      return diff(args[0], args[1], flags);
    case "dump":
      dump(rest[0], rest.slice(1));
      return 0;
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(0, 6).join("\n"));
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
