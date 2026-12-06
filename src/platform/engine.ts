// エンジンの口。デスクトップ版は Rust 側 (src-tauri/src/engine.rs → usi クレート) がエンジンを起動する。
// 同時に何台か動かせる (起動ごとの番号 id で区別)。ブラウザ版では使えない (後日 WASM のエンジンを載せるなら、
// 同じ EngineBackend を実装する)。テストと ?debug の画面では偽エンジン (engineFake.ts)。

import type { EngineEvent, EnginePosition, ProbeResult } from "../core/engine/types";
import { invoke, isDesktop } from "./desktop";

export interface EngineTimeouts {
  usiokSec?: number;
  readyokSec?: number;
  bestmoveSec?: number;
  quitSec?: number;
}

export interface EngineBackend {
  readonly kind: "desktop" | "fake" | "wasm";
  /** 実行ファイルを選ぶ (選んだものを覚える)。選ばなければ null */
  pickExecutable(): Promise<string | null>;
  /** 覚えている実行ファイル (新しい順) */
  knownExecutables(): Promise<string[]>;
  /** 起動して名前と設定の一覧だけ受け取り、すぐ終える。フォルダの設定ファイルも添える */
  probe(path: string): Promise<ProbeResult>;
  cpuCount(): Promise<number>;
  /** 起動する。返すのは起動の番号 (以後の操作と出来事に付く) */
  start(path: string, options: Array<[string, string]>, timeouts?: EngineTimeouts): Promise<number>;
  analyze(id: number, position: EnginePosition, maxMs: number | null): Promise<void>;
  stop(id: number): Promise<void>;
  setOptions(id: number, options: Array<[string, string]>): Promise<void>;
  /** 終える (終わるまで待つ)。動いていなければ何もしない */
  quit(id: number): Promise<void>;
  quitAll(): Promise<void>;
  /** 通信ログ (最後の数百行) */
  log(id: number): Promise<string[]>;
  /** 出来事を受け取る。返す関数で外す */
  listen(handler: (id: number, event: EngineEvent) => void): () => void;
}

class DesktopEngineBackend implements EngineBackend {
  readonly kind = "desktop";
  pickExecutable(): Promise<string | null> {
    return invoke<string | null>("engine_pick");
  }
  knownExecutables(): Promise<string[]> {
    return invoke<string[]>("engine_known");
  }
  probe(path: string): Promise<ProbeResult> {
    return invoke<ProbeResult>("engine_probe", { path });
  }
  cpuCount(): Promise<number> {
    return invoke<number>("engine_cpu_count");
  }
  start(path: string, options: Array<[string, string]>, timeouts?: EngineTimeouts): Promise<number> {
    return invoke<number>("engine_start", { path, options, timeouts: timeouts ?? null });
  }
  analyze(id: number, position: EnginePosition, maxMs: number | null): Promise<void> {
    return invoke<void>("engine_analyze", { id, sfen: position.sfen, moves: position.moves, key: position.key, maxMs });
  }
  stop(id: number): Promise<void> {
    return invoke<void>("engine_stop", { id });
  }
  setOptions(id: number, options: Array<[string, string]>): Promise<void> {
    return invoke<void>("engine_set_options", { id, options });
  }
  quit(id: number): Promise<void> {
    return invoke<void>("engine_quit", { id });
  }
  quitAll(): Promise<void> {
    return invoke<void>("engine_quit_all");
  }
  log(id: number): Promise<string[]> {
    return invoke<string[]>("engine_log", { id });
  }
  listen(handler: (id: number, event: EngineEvent) => void): () => void {
    let off: (() => void) | null = null;
    let cancelled = false;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen<{ id: number; event: EngineEvent }>("kiricanvas://engine", (e) => handler(e.payload.id, e.payload.event)).then((f) => {
        if (cancelled) f();
        else off = f;
      }),
    );
    return () => {
      cancelled = true;
      off?.();
    };
  }
}

/** ?debug (ブラウザ版) で偽エンジンを使う (検討欄を試すため。実際のエンジンにはつながない) */
export function debugFakeEngine(): boolean {
  return typeof location !== "undefined" && new URLSearchParams(location.search).has("debug");
}

/** エンジン検討を使えるか (デスクトップ版、または ?debug の偽エンジン) */
export function engineAvailable(): boolean {
  return isDesktop() || debugFakeEngine();
}

let backend: EngineBackend | null | undefined;

/** いまの環境の口 (使えなければ null)。差し替えはテスト用 */
export function engineBackend(): EngineBackend | null {
  if (backend !== undefined) return backend;
  if (isDesktop()) backend = new DesktopEngineBackend();
  else backend = null;
  return backend;
}

export function setEngineBackend(b: EngineBackend | null): void {
  backend = b;
}
