// 外部ツール: いまの局面までの手順 (USI) を、利用者が登録したプログラムに渡して実行する (デスクトップ版だけ)。
// ツリーの右クリック (そのノードまでの手順) と、Ctrl/⌘+B (一覧の 1 つ目に、いまの局面までの棋譜。仮の割り当て) から呼ぶ。
// 結果は知らせ欄に出す: 標準出力の最初の行 (無ければ「終わりました」)。0 以外で終わった・時間切れはエラー。
//
// 手順を受け取る:
// - 1 回きりのツールが 2 行目以降に `position …` を出したら、すぐ棋譜にする (定跡には足さない)。
//   終わる前に局面を動かしていたら棋譜を替えず、知らせ欄の「手順を開く」に回す。
// - 追従のツール (follow*): 動かし続け、届いた局面に棋譜を合わせ続ける。動かせるのはアプリに 1 つ。状態は棋譜欄の見出しに出す。
//   `position …` の行のほか、CSA の棋譜 (`csa begin` 〜 `csa end`) も受け取る。CSA はコメントも棋譜に付ける。

import type { GameEnd } from "../core/formats/gameEnd";
import { reactive } from "vue";
import { decodeCsaBytes, parseCsaGame } from "../core/formats/csaGame";
import { parsePositionLine } from "../core/formats/usiPosition";
import {
  type ExternalTool,
  type FollowMessage,
  type ToolRunResult,
  listTools,
  listenFollow,
  runTool,
  startFollowTool,
  stopFollowTool,
  toolsAvailable,
} from "../platform/tools";
import { askConfirm } from "./confirm";
import { type Session, notify, session, ui } from "./session";

export const toolsUi = reactive({
  list: [] as ExternalTool[],
  settingsOpen: false,
  /** 実行中のツールの id (同じツールを重ねて走らせない) */
  running: [] as string[],
});

export async function loadTools(): Promise<void> {
  if (!toolsAvailable()) return;
  listenFollow(onFollowMessage);
  try {
    toolsUi.list = await listTools();
  } catch (e) {
    notify(`外部ツールの登録を読めませんでした: ${(e as Error).message}`, "error");
  }
}

/** 知らせ欄に出す文 (失敗なら kind = error) */
export function describeResult(name: string, r: Pick<ToolRunResult, "code" | "timedOut" | "stdout" | "stderr">): { message: string; kind: "info" | "error" } {
  const first = r.stdout[0] ?? "";
  if (r.timedOut) return { message: `${name}: 時間切れで止めました${first ? ` (${first})` : ""}`, kind: "error" };
  if (r.code !== 0) {
    const why = r.stderr[0] ?? first;
    return { message: `${name}: 失敗しました (終了コード ${r.code ?? "なし"})${why ? `: ${why}` : ""}`, kind: "error" };
  }
  return { message: `${name}: ${first || "終わりました"}`, kind: "info" };
}

export async function runExternalTool(tool: ExternalTool, usi: string, sfen: string): Promise<void> {
  if (toolsUi.running.includes(tool.id)) {
    notify(`${tool.name} はまだ動いています`);
    return;
  }
  toolsUi.running.push(tool.id);
  notify(`${tool.name}: 実行中…`);
  const before = positionMark();
  try {
    const result = await runTool(tool.id, usi, sfen);
    const { message, kind } = describeResult(tool.name, result);
    await showReturned(message, kind, result, before);
  } catch (e) {
    notify(`${tool.name}: ${(e as Error).message}`, "error");
  } finally {
    toolsUi.running = toolsUi.running.filter((id) => id !== tool.id);
  }
}

// ---- 1 回きりのツールが返した手順 ---------------------------------------------------

/** いまの局面の印 (タブ・棋譜・位置)。ツールが動いている間に動かしたかを見る */
const positionMark = (): { session: Session; key: string } => ({ session: session.value, key: recordKey(session.value, true) });
const recordKey = (s: Session, withPly = false): string => `${s.record.moves.join(" ")}${withPly ? `@${s.record.ply}` : ""}`;

/** ツールの結果を知らせ、返ってきた手順があれば棋譜にする (局面を動かしていたら「手順を開く」に回す) */
export async function showReturned(message: string, kind: "info" | "error", result: ToolRunResult, before: { session: Session; key: string }): Promise<void> {
  const line = kind === "info" ? result.position : null;
  if (!line) return notify(message, kind);
  const open = async () => {
    // Ctrl/⌘+V で USI を貼ったのと同じ (定跡には足さない)。読めたら、ツールの知らせを出し直す
    const s = session.value;
    const was = recordKey(s, true);
    await s.loadRecord(line, false, askConfirm);
    if (recordKey(s, true) !== was) notify(message);
  };
  if (session.value === before.session && recordKey(session.value, true) === before.key) await open();
  else notify(message, "info", { label: "手順を開く", run: () => void open() });
}

// ---- 追従 ---------------------------------------------------------------------------

export const followUi = reactive({
  /** off = 動かしていない / on = 追従中 / ended = ツールが終わった (見出しに残す。× で消す) */
  status: "off" as "off" | "on" | "ended",
  /** 起動ごとの番号 (前の追従の知らせを捨てる) */
  run: 0,
  name: "",
  /** 終わったときの終了コード */
  code: null as number | null,
  /** 最後に届いた局面の手数 (開始局面からの手の数。まだ届いていなければ -1) */
  latestPly: -1,
  /** 届いた局面を棋譜に入れられなかった理由 (開始局面がツリーに無い)。入れられたら消える */
  problem: "",
});

/** 最後に届いた局面 (comments・end は CSA で届いたときだけ。開始局面からの手順を空白でつないだ鍵 → コメント) */
let latest: { startSfen: string; moves: string[]; comments?: Map<string, string>; end?: GameEnd | null } | null = null;
/** 最後に棋譜へ入れたあとの棋譜 (これと違えば、利用者が手順から外れた) */
let applied: string | null = null;
/** その手順 (棋譜の開始局面からの手)。次に届いた手順がこの続きなら、外れていても棋譜の木を残す */
let appliedLine: string[] | null = null;

/**
 * 棋譜が、最後に受け取った手順から外れているか (違う手を指した・別の手順を選んだ・別の開始局面のタブ)。外れている間は棋譜に入れない。
 * 棋譜は開始局面ごとに 1 つなので、同じ開始局面のタブなら、どのタブへ移っても外れない
 */
export function followDetached(): boolean {
  void ui.revision;
  return followUi.status === "on" && applied !== null && recordKey(session.value) !== applied;
}

function applyLatest(toEnd: boolean): void {
  if (!latest) return;
  const s = session.value;
  if (s.receiveLine(latest.startSfen, latest.moves, { addToTree: ui.addToTree, toEnd, after: appliedLine, comments: latest.comments, end: latest.end })) {
    applied = recordKey(s);
    appliedLine = [...s.record.moves];
    followUi.problem = "";
  } else {
    followUi.problem = "届いた局面の開始局面が、このツリーにありません";
  }
}

/** 追従のツールからの知らせ (Rust 側から。テストからも呼ぶ) */
export function onFollowMessage(m: FollowMessage): void {
  if (m.run !== followUi.run || followUi.status !== "on") return;
  if (m.kind === "end") {
    followUi.status = "ended";
    followUi.code = m.code;
    return;
  }
  const line = m.kind === "csa" ? parseCsaGame(decodeCsaBytes(Uint8Array.from(m.bytes))) : parsePositionLine(m.line);
  if (!line) return; // 読めない行・棋譜は読み捨てる
  latest = line;
  followUi.latestPly = line.moves.length;
  if (!followDetached()) applyLatest(false);
}

/** 追従が始まった (番号と名前を覚える。テストからも呼ぶ) */
export function followStarted(run: number, name: string): void {
  latest = null;
  applied = null;
  appliedLine = null;
  Object.assign(followUi, { status: "on", run, name, code: null, latestPly: -1, problem: "" });
}

/** 追従を始める (前の追従は止めてから)。標準入力には始めたときの局面を渡す */
export async function startFollow(tool: ExternalTool, usi: string, sfen: string): Promise<void> {
  // 前の追従の知らせは、ここから捨てる
  followUi.run = 0;
  try {
    followStarted(await startFollowTool(tool.id, usi, sfen), tool.name);
  } catch (e) {
    followUi.status = "off";
    notify(`${tool.name}: ${(e as Error).message}`, "error");
  }
}

/** 止める (棋譜はそのまま残る) */
export async function stopFollow(): Promise<void> {
  const running = followUi.status === "on";
  followUi.status = "off";
  if (!running || !toolsAvailable()) return;
  try {
    await stopFollowTool();
  } catch (e) {
    notify(`${followUi.name}: ${(e as Error).message}`, "error");
  }
}

/** 「最新 N 手目へ戻る」: 最後に届いた手順に棋譜を戻し、その局面へ動いて追従に戻る */
export function resumeFollow(): void {
  applyLatest(true);
}
