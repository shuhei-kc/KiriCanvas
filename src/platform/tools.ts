// 外部ツールの口 (デスクトップ版だけ)。Rust 側は src-tauri/src/tools.rs。
// 登録できるのはダイアログで選んだ実行ファイルだけで、画面から変えられるのは表示名・種別・並び順・削除だけ。

import { invoke, isDesktop } from "./desktop";

/** 種別: once = 1 回きり (終わるまで待って結果を出す) / follow = 追従 (動かし続けて、出てくる局面に棋譜を合わせる) */
export type ToolKind = "once" | "follow";

export interface ExternalTool {
  id: string;
  name: string;
  path: string;
  kind: ToolKind;
}

export interface ToolRunResult {
  /** 終了コード (時間切れなどで無ければ null) */
  code: number | null;
  timedOut: boolean;
  stdout: string[];
  stderr: string[];
  /** ツールが返した手順: 標準出力の 2 行目以降の、最後の `position …` 行 (無ければ null) */
  position: string | null;
}

/** 追従のツールからの知らせ (run は起動ごとの番号) */
export type FollowMessage =
  | { kind: "position"; run: number; line: string }
  /** CSA の棋譜の全体 (バイト列。文字コードは見ていない) */
  | { kind: "csa"; run: number; bytes: number[] }
  | { kind: "end"; run: number; code: number | null };

/** 登録できる数 (Rust 側の MAX_TOOLS と同じ) */
export const MAX_TOOLS = 16;

export const toolsAvailable = (): boolean => isDesktop();

export const listTools = (): Promise<ExternalTool[]> => invoke<ExternalTool[]>("tools_list");

/** 実行ファイルを選んで末尾に足す (選ばなければ今の一覧) */
export const addTool = (): Promise<ExternalTool[]> => invoke<ExternalTool[]>("tools_add");

/** 並び・表示名・種別を当てる (載せなかったものは消える) */
export const updateTools = (edits: Array<{ id: string; name: string; kind: ToolKind }>): Promise<ExternalTool[]> => invoke<ExternalTool[]>("tools_update", { edits });

/** usi: `position startpos moves …` 形式。sfen: その局面 (手数つき) */
export const runTool = (id: string, usi: string, sfen: string): Promise<ToolRunResult> => invoke<ToolRunResult>("tools_run", { id, usi, sfen });

/** 追従を始める (前の追従は Rust 側が止める)。起動ごとの番号を返す */
export const startFollowTool = (id: string, usi: string, sfen: string): Promise<number> => invoke<number>("tools_follow_start", { id, usi, sfen });

export const stopFollowTool = (): Promise<void> => invoke<void>("tools_follow_stop");

/** 追従のツールからの知らせを受け取る。戻り値で受け取りをやめる */
export function listenFollow(handler: (m: FollowMessage) => void): () => void {
  let off: (() => void) | null = null;
  let cancelled = false;
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen<FollowMessage>("kiricanvas://tool-follow", (e) => handler(e.payload)).then((f) => {
      if (cancelled) f();
      else off = f;
    }),
  );
  return () => {
    cancelled = true;
    off?.();
  };
}
