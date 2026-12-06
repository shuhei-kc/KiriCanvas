// 偽エンジン (TypeScript 版)。Rust 側の fake_usi と同じふるまいで、テストと ?debug の画面で使う。
// 実際のエンジンにはつながない。何台でも起動できる。評価値は手番側から見た値 (depth × 10 + 候補の番号)、
// 読み筋はその局面で指せる手から作る。

import { Position, Square } from "tsshogi";
import type { EngineEvent, EngineInfo, EnginePosition, EngineSnapshot, OptionFile, ProbeResult, SnapshotLine } from "../core/engine/types";
import type { EngineBackend, EngineTimeouts } from "./engine";

export const FAKE_INFO: EngineInfo = {
  name: "FakeEngine 1.0",
  author: "KiriCanvas tests",
  options: [
    { name: "USI_Hash", type: "spin", default: "16", min: 1, max: 1024, vars: [] },
    { name: "USI_Ponder", type: "check", default: "true", min: null, max: null, vars: [] },
    { name: "Threads", type: "spin", default: "1", min: 1, max: 64, vars: [] },
    { name: "MultiPV", type: "spin", default: "1", min: 1, max: 10, vars: [] },
    { name: "USI_OwnBook", type: "check", default: "true", min: null, max: null, vars: [] },
    { name: "EvalDir", type: "string", default: "eval", min: null, max: null, vars: [] },
    { name: "Style", type: "combo", default: "Normal", min: null, max: null, vars: ["Solid", "Normal", "Risky"] },
    { name: "ClearHash", type: "button", default: null, min: null, max: null, vars: [] },
  ],
};

export const FAKE_OPTION_FILES: OptionFile[] = [{ file: "engine_options.txt", entries: [{ name: "Threads", value: "4" }] }];

export interface FakeOptions {
  /** info を出す間隔 (ms) */
  intervalMs?: number;
  /** usiok → readyok までの時間 (ms) */
  readyMs?: number;
  /** 詰みの値を出す */
  mate?: boolean;
  /** go で異常終了する */
  crashOnGo?: boolean;
}

const legalCache = new Map<string, string[]>();

/** その局面で指せる手 (盤上の駒を動かす手だけ) を決まった順に並べる (偽の読み筋用) */
function legalMoves(sfen: string): string[] {
  const cached = legalCache.get(sfen);
  if (cached) return cached;
  const parts = sfen.trim().split(/\s+/);
  const position = Position.newBySFEN(parts.length >= 4 ? parts.join(" ") : `${parts.join(" ")} 1`);
  const out: string[] = [];
  if (position) {
    for (let f = 0; f < 81; f++) {
      const from = Square.newByIndex(f);
      const piece = position.board.at(from);
      if (!piece || piece.color !== position.color) continue;
      for (let t = 0; t < 81; t++) {
        const m = position.createMove(from, Square.newByIndex(t));
        if (!m) continue;
        if (position.isValidMove(m)) out.push(m.usi);
        else if (position.isValidMove(m.withPromote())) out.push(m.withPromote().usi);
      }
    }
  }
  out.sort();
  legalCache.set(sfen, out);
  return out;
}

interface Instance {
  id: number;
  alive: boolean;
  multipv: number;
  search: number;
  timer: ReturnType<typeof setInterval> | null;
  current: { key: string; depth: number; lines: Map<number, SnapshotLine>; started: number; maxMs: number | null } | null;
  received: string[];
}

export class FakeEngineBackend implements EngineBackend {
  readonly kind = "fake";
  private handlers = new Set<(id: number, e: EngineEvent) => void>();
  private nextId = 0;
  private instances = new Map<number, Instance>();
  /** 受け取ったもの (全部。検証用) */
  readonly received: string[] = [];
  readonly known: string[] = ["/fake/engine"];

  constructor(private readonly opts: FakeOptions = {}) {}

  private emit(id: number, e: EngineEvent): void {
    for (const h of [...this.handlers]) h(id, e);
  }

  /** その起動が受け取ったもの */
  receivedBy(id: number): string[] {
    return this.instances.get(id)?.received ?? [];
  }

  /** 動いている台数 */
  get running(): number {
    return [...this.instances.values()].filter((i) => i.alive).length;
  }

  pickExecutable(): Promise<string | null> {
    return Promise.resolve("/fake/engine");
  }
  knownExecutables(): Promise<string[]> {
    return Promise.resolve([...this.known]);
  }
  probe(path: string): Promise<ProbeResult> {
    this.received.push(`probe ${path}`);
    return Promise.resolve({ info: FAKE_INFO, optionFiles: FAKE_OPTION_FILES });
  }
  cpuCount(): Promise<number> {
    return Promise.resolve(8);
  }

  private take(id: number, line: string, inst?: Instance): void {
    this.received.push(line);
    (inst ?? this.instances.get(id))?.received.push(line);
  }

  start(path: string, options: Array<[string, string]>, _timeouts?: EngineTimeouts): Promise<number> {
    const id = ++this.nextId;
    const inst: Instance = { id, alive: true, multipv: 1, search: 0, timer: null, current: null, received: [] };
    this.instances.set(id, inst);
    this.take(id, `start ${path}`, inst);
    for (const [k, v] of options) {
      this.take(id, `setoption name ${k} value ${v}`, inst);
      if (k === "MultiPV") inst.multipv = Math.max(1, Number(v) || 1);
    }
    setTimeout(() => {
      if (!inst.alive) return;
      this.emit(id, { type: "started", info: FAKE_INFO });
      setTimeout(() => {
        if (!inst.alive) return;
        this.emit(id, { type: "ready" });
      }, this.opts.readyMs ?? 0);
    }, 0);
    return Promise.resolve(id);
  }

  private snapshot(inst: Instance, final: boolean, reason: EngineSnapshot["stopReason"]): EngineSnapshot {
    const c = inst.current!;
    const lines = [...c.lines.values()].sort((a, b) => a.multipv - b.multipv);
    return {
      search: inst.search,
      key: c.key,
      final,
      stopReason: reason,
      elapsedMs: Date.now() - c.started,
      depth: c.depth,
      nodes: c.depth * 1000,
      nps: 100000,
      hashfull: Math.min(999, c.depth * 7),
      lines,
    };
  }

  private tick(inst: Instance): void {
    const c = inst.current;
    if (!c) return;
    c.depth++;
    const moves = legalMoves(c.key);
    for (let k = 1; k <= inst.multipv && k <= Math.max(1, moves.length); k++) {
      const first = moves[(k - 1) % Math.max(1, moves.length)];
      c.lines.set(k, {
        multipv: k,
        depth: c.depth,
        seldepth: c.depth + 3,
        score: this.opts.mate && k === 1 ? { kind: "mate", plies: 7, win: true } : { kind: "cp", value: c.depth * 10 + k },
        bound: null,
        nodes: c.depth * 1000,
        time: Date.now() - c.started,
        pv: first ? [first] : [],
      });
    }
    this.emit(inst.id, { type: "snapshot", ...this.snapshot(inst, false, null) });
    if (c.maxMs !== null && Date.now() - c.started >= c.maxMs) this.finish(inst, "timeLimit");
  }

  private finish(inst: Instance, reason: EngineSnapshot["stopReason"]): void {
    if (inst.timer) clearInterval(inst.timer);
    inst.timer = null;
    if (inst.current) {
      this.emit(inst.id, { type: "snapshot", ...this.snapshot(inst, true, reason) });
      inst.current = null;
    }
  }

  private live(id: number): Instance {
    const inst = this.instances.get(id);
    if (!inst?.alive) throw new Error("エンジンが動いていません");
    return inst;
  }

  analyze(id: number, position: EnginePosition, maxMs: number | null): Promise<void> {
    let inst: Instance;
    try {
      inst = this.live(id);
    } catch (e) {
      return Promise.reject(e);
    }
    this.take(id, `position ${position.sfen} moves ${position.moves.join(" ")}`.trimEnd(), inst);
    if (inst.current?.key === position.key) return Promise.resolve();
    if (inst.current) this.finish(inst, "replaced");
    if (this.opts.crashOnGo) {
      inst.alive = false;
      this.emit(id, { type: "exited", reason: "crashed", message: "エンジンが終了しました (終了コード 3)", stderrTail: ["fatal: eval file not found"], lastReceived: "readyok" });
      return Promise.resolve();
    }
    inst.search++;
    this.take(id, "go infinite", inst);
    inst.current = { key: position.key, depth: 0, lines: new Map(), started: Date.now(), maxMs };
    this.emit(id, { type: "searching", search: inst.search, key: position.key });
    inst.timer = setInterval(() => this.tick(inst), this.opts.intervalMs ?? 100);
    return Promise.resolve();
  }

  stop(id: number): Promise<void> {
    const inst = this.instances.get(id);
    if (inst?.current) {
      this.take(id, "stop", inst);
      this.finish(inst, "requested");
    }
    return Promise.resolve();
  }

  setOptions(id: number, options: Array<[string, string]>): Promise<void> {
    const inst = this.instances.get(id);
    if (!inst?.alive) return Promise.resolve();
    for (const [k, v] of options) {
      this.take(id, `setoption name ${k} value ${v}`, inst);
      if (k === "MultiPV") inst.multipv = Math.max(1, Number(v) || 1);
    }
    if (inst.current) {
      const { key, maxMs } = inst.current;
      this.finish(inst, "options");
      void this.analyze(id, { sfen: "startpos", moves: [], key }, maxMs);
    }
    return Promise.resolve();
  }

  quit(id: number): Promise<void> {
    const inst = this.instances.get(id);
    if (!inst?.alive) return Promise.resolve();
    if (inst.timer) clearInterval(inst.timer);
    inst.timer = null;
    inst.current = null;
    inst.alive = false;
    this.take(id, "quit", inst);
    this.emit(id, { type: "exited", reason: "quit", message: "エンジンを終了しました", stderrTail: [], lastReceived: null });
    return Promise.resolve();
  }

  async quitAll(): Promise<void> {
    for (const id of [...this.instances.keys()]) await this.quit(id);
  }

  log(id: number): Promise<string[]> {
    return Promise.resolve(this.receivedBy(id).map((l) => `> ${l}`));
  }

  listen(handler: (id: number, event: EngineEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}
