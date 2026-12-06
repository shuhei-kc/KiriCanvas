// エンジン検討の型 (Rust 側 src-tauri/usi の Event / Snapshot を JSON にしたもの)。
// 評価値は **探索した局面の手番側から見た値のまま** 届く。先手から見た値に直すのは score.ts。

/** 評価値。cp は centipawn (歩 1 枚 ≒ 100)。mate は詰みまでの手数 (手番側が詰ますなら win)。手数が分からない `+` / `-` は plies null */
export type EngineScore = { kind: "cp"; value: number } | { kind: "mate"; plies: number | null; win: boolean };

/** その値以上 / 以下としか分かっていない途中の値 (記録しない) */
export type EngineBound = "lower" | "upper";

export type StopReason = "requested" | "replaced" | "timeLimit" | "options" | "engineEnded";
export type ExitReason = "quit" | "crashed" | "timeout" | "writeFailed";

export interface SnapshotLine {
  multipv: number;
  depth: number | null;
  seldepth: number | null;
  score: EngineScore | null;
  bound: EngineBound | null;
  nodes: number | null;
  time: number | null;
  /** 読み筋 (USI のまま。指せるかは pv.ts で確かめて切る) */
  pv: string[];
}

/** 1 つの探索 (go) のいまの結果。search は go の番号、key は探索した局面 (手数なしの SFEN) */
export interface EngineSnapshot {
  search: number;
  key: string;
  /** bestmove を受けた後 (止めた・時間が来た)。この後この番号の結果は来ない */
  final: boolean;
  stopReason: StopReason | null;
  elapsedMs: number;
  depth: number | null;
  nodes: number | null;
  nps: number | null;
  hashfull: number | null;
  lines: SnapshotLine[];
}

export type UsiOptionType = "check" | "spin" | "combo" | "button" | "string" | "filename";

/** エンジンが申告した設定 (`option name ... type ...`) */
export interface UsiOption {
  name: string;
  type: UsiOptionType;
  default: string | null;
  min: number | null;
  max: number | null;
  vars: string[];
}

export interface EngineInfo {
  name: string;
  author: string;
  options: UsiOption[];
}

/** エンジンのフォルダにある設定ファイルの 1 行 (やねうら王はこれで GUI の setoption を上書きする) */
export interface OptionEntry {
  name: string;
  value: string;
}

export interface OptionFile {
  /** エンジンのフォルダからの相対パス (engine_options.txt など) */
  file: string;
  entries: OptionEntry[];
}

/** 登録のときの問い合わせの結果 */
export interface ProbeResult {
  info: EngineInfo;
  optionFiles: OptionFile[];
}

export type EngineEvent =
  | { type: "started"; info: EngineInfo }
  | { type: "ready" }
  | { type: "searching"; search: number; key: string }
  | ({ type: "snapshot" } & EngineSnapshot)
  | { type: "exited"; reason: ExitReason; message: string; stderrTail: string[]; lastReceived: string | null };

/** 探索する局面: 開始局面 (startpos 可) とそこからの手順、突き合わせ用の key (探索する局面の手数なしの SFEN) */
export interface EnginePosition {
  sfen: string;
  moves: string[];
  key: string;
}
