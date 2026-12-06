// エンジン検討の状態 (検討欄・候補手の表・盤の矢印で共有する)。
//
// - 「検討」を開くと欄が出る。欄の「開始」で、検討に使う登録 (主エンジン + 副エンジン。最大 4 台) を起動し、
//   いまの局面を考え続ける (局面が変わったら 100 ms まとめてから新しい局面へ。ShogiHome と同じ)
// - 1 台 = 1 つの EngineSession。届いた結果はどの局面 (key) のものかを持ち、いまの局面と違うもの・古い番号のものは捨てる
// - 評価値は先手から見た値に直す (core/engine/score.ts)。読み筋は指せる所まで (core/engine/pv.ts)
// - USI の状態は Rust 側 (または偽エンジン) だけが持つ。ここは「いまの結果のまとめ」と操作だけ
// - 候補手の表の「エンジン」の列と矢印は主エンジン (検討の 1 台目) の値

import { computed, markRaw, reactive, watch } from "vue";
import { type DisplayedScore, displayEngineScore } from "../core/engine/score";
import { type EngineProfile, type EngineSettings, loadSettings, multipvName, researchProfiles, saveSettings, startupOptions } from "../core/engine/settings";
import { type EngineEvent, type EngineSnapshot, type SnapshotLine, type StopReason } from "../core/engine/types";
import { validatePv } from "../core/engine/pv";
import { type EngineBackend, engineBackend } from "../platform/engine";
import { sfenMain } from "../platform/precedents";
import { candidateOrder } from "./references";
import { notify, session, ui } from "./session";

export type EngineStatus = "off" | "starting" | "ready" | "searching" | "stopped" | "error";

export const engineUi = reactive({
  /** 検討欄を出している */
  open: false,
  /** 局面を追いかけて考え続けている (開始 / 停止) */
  following: false,
  /** 登録の画面を開いている */
  settingsOpen: false,
  /** 登録 (この端末に覚える) */
  settings: loadSettings() as EngineSettings,
  /** 欄に出す知らせ (起動できないなど) */
  message: "",
  /** 通信ログを出している登録の id (null = 出していない) */
  logFor: null as string | null,
});

export interface EngineLineView {
  multipv: number;
  /** 読み筋の最初の手 (無ければ "") */
  usi: string;
  label: string;
  score: DisplayedScore | null;
  depth: number | null;
  seldepth: number | null;
  nodes: number | null;
  /** 指せる所までの読み筋 (日本語)。cut なら指せない手で切った */
  pvLabels: string[];
  pvUsi: string[];
  cut: boolean;
}

export interface EngineView {
  key: string;
  search: number;
  final: boolean;
  stopReason: StopReason | null;
  elapsedMs: number;
  depth: number | null;
  nodes: number | null;
  nps: number | null;
  hashfull: number | null;
  lines: EngineLineView[];
}

/** 動いている (起動中を含む) エンジン 1 台 */
export interface EngineSession {
  profileId: string;
  label: string;
  /** 起動の番号 (起動の返事を待っている間は 0) */
  id: number;
  status: EngineStatus;
  /** id name */
  name: string;
  message: string;
  multipv: number;
  canMultiPv: boolean;
  /** いまの結果 (探索した局面 key つき。局面が変わって新しい結果が来るまでは前の局面の結果が残る) */
  view: EngineView | null;
  /** 起動したときの設定 (変わっていたら起動し直す) */
  startedWith: string;
}

/** 検討の順 (1 台目が主エンジン) */
export const sessions = reactive<EngineSession[]>([]);

/** いまの局面 (手数なしの SFEN。候補手の表と同じ鍵) */
export const currentKey = computed(() => {
  void ui.revision;
  return sfenMain(session.value.sfen());
});

/** 候補手の表・矢印用: 主エンジンの、いまの局面の手 → 値 (読み筋の最初の手ごと。同じ手が 2 行にあれば上の行) */
export const engineScoresByUsi = computed(() => {
  const m = new Map<string, { score: DisplayedScore; depth: number | null; multipv: number }>();
  const v = sessions[0]?.view;
  if (!v || v.key !== currentKey.value) return m;
  for (const l of v.lines) if (l.usi && l.score && !m.has(l.usi)) m.set(l.usi, { score: l.score, depth: l.depth, multipv: l.multipv });
  return m;
});

function toLineView(key: string, l: SnapshotLine): EngineLineView {
  const pv = validatePv(key, l.pv);
  return {
    multipv: l.multipv,
    usi: pv.usi[0] ?? "",
    label: pv.labels[0] ?? (l.pv[0] ? `(${l.pv[0]})` : ""),
    score: displayEngineScore(l.score, key, l.bound),
    depth: l.depth,
    seldepth: l.seldepth,
    nodes: l.nodes,
    pvLabels: pv.labels,
    pvUsi: pv.usi,
    cut: pv.cut,
  };
}

export function toEngineView(s: EngineSnapshot): EngineView {
  return {
    key: s.key,
    search: s.search,
    final: s.final,
    stopReason: s.stopReason,
    elapsedMs: s.elapsedMs,
    depth: s.depth,
    nodes: s.nodes,
    nps: s.nps,
    hashfull: s.hashfull,
    lines: s.lines.map((l) => toLineView(s.key, l)),
  };
}

/** 局面の変化をまとめる時間 (矢印キーを押し続けたときのため。ShogiHome と同じ) */
export const POSITION_DEBOUNCE_MS = 100;

const signature = (p: EngineProfile): string => JSON.stringify([p.path, startupOptions(p), p.maxSeconds]);

class EngineController {
  private backend: EngineBackend | null = null;
  private off: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 起動ごとに探索を頼んだ局面 (同じ局面を 2 度頼まない) */
  private asked = new Map<number, string>();
  /** 起動の返事 (番号) より先に届いた出来事 (届いた順に後で処理する) */
  private early = new Map<number, EngineEvent[]>();

  constructor() {
    watch(currentKey, () => this.onPositionChanged());
  }

  private use(): EngineBackend {
    if (!this.backend) {
      const b = engineBackend();
      if (!b) throw new Error("この環境ではエンジンを使えません (デスクトップ版だけ)");
      this.backend = b;
      this.off = b.listen((id, e) => this.onEvent(id, e));
    }
    return this.backend;
  }

  /** テスト用: 口を差し替える (動いていれば終える) */
  async setBackend(b: EngineBackend | null): Promise<void> {
    await this.quit();
    this.off?.();
    this.off = null;
    this.backend = b;
    if (b) this.off = b.listen((id, e) => this.onEvent(id, e));
  }

  private onEvent(id: number, e: EngineEvent): void {
    const s = sessions.find((x) => x.id === id);
    if (!s) {
      // 起動の返事より先に来た (番号がまだ付いていない) か、終えたエンジンのもの
      if (sessions.some((x) => x.id === 0)) {
        const q = this.early.get(id) ?? [];
        q.push(e);
        this.early.set(id, q);
      }
      return;
    }
    switch (e.type) {
      case "started":
        s.name = e.info.name;
        break;
      case "ready":
        s.status = "ready";
        this.asked.delete(id);
        if (engineUi.following) this.analyzeNow(s);
        break;
      case "searching":
        // 前の結果は新しい結果が来るまで残す (消すと欄がチカチカする)。表は key が違う間は薄く出す
        if (e.key === currentKey.value) s.status = "searching";
        break;
      case "snapshot": {
        // いまの局面でないもの・古い番号のものは捨てる
        if (e.key !== currentKey.value) break;
        const v = s.view;
        if (v && v.key === e.key && e.search < v.search) break;
        s.view = markRaw(toEngineView(e));
        if (e.final) {
          if (s.status === "searching") s.status = e.stopReason === "replaced" || e.stopReason === "options" ? "ready" : "stopped";
          // 勝手に終わった (詰みなど)・時間が来た: 局面が変わるまで待つ
          if (e.stopReason === "engineEnded" || e.stopReason === "timeLimit") s.status = "stopped";
        }
        break;
      }
      case "exited":
        this.asked.delete(id);
        if (e.reason === "quit") {
          const i = sessions.indexOf(s);
          if (i >= 0) sessions.splice(i, 1);
        } else {
          s.status = "error";
          const tail = e.stderrTail.length ? ` / 標準エラー: ${e.stderrTail[e.stderrTail.length - 1]}` : "";
          const last = e.lastReceived ? ` / 最後に受け取ったもの: ${e.lastReceived}` : "";
          s.message = `${e.message}${tail}${last}`;
          notify(`エンジン ${s.label}: ${e.message}`, "error");
          // 全部落ちたら追いかけるのをやめる
          if (!sessions.some((x) => x.status !== "error")) {
            engineUi.following = false;
            clearTimeout(this.timer);
          }
        }
        break;
    }
  }

  private onPositionChanged(): void {
    clearTimeout(this.timer);
    if (!engineUi.following) return;
    for (const s of sessions) if (s.status === "stopped") s.status = "ready";
    this.timer = setTimeout(() => this.analyzeNow(), POSITION_DEBOUNCE_MS);
  }

  /** いまの局面を考えるよう頼む (1 台、または動いている全部)。準備ができていない台は readyok の後に頼む */
  private analyzeNow(only?: EngineSession): void {
    if (!only) clearTimeout(this.timer);
    if (!engineUi.following || !this.backend) return;
    const key = currentKey.value;
    const s = session.value;
    const root = s.rootSfen.trim().split(/\s+/);
    const sfen = root.length >= 4 ? root.join(" ") : `${root.join(" ")} 1`;
    const moves = [...s.moves];
    for (const t of only ? [only] : [...sessions]) {
      if (t.id === 0 || (t.status !== "ready" && t.status !== "searching" && t.status !== "stopped")) continue;
      if (this.asked.get(t.id) === key && t.status === "searching") continue;
      this.asked.set(t.id, key);
      const profile = engineUi.settings.profiles.find((p) => p.id === t.profileId);
      const maxMs = profile?.maxSeconds ? Math.round(profile.maxSeconds * 1000) : null;
      this.backend.analyze(t.id, { sfen, moves, key }, maxMs).catch((e: Error) => {
        t.message = e.message;
        t.status = "error";
      });
    }
  }

  /** 検討に使う登録 (順に) */
  desired(): EngineProfile[] {
    return researchProfiles(engineUi.settings);
  }

  /**
   * 動いているエンジンを検討に使う登録に合わせる: 外れた・設定の変わった台は終え、足りない台は起動する。
   * 並びは登録の順 (1 台目が主エンジン)
   */
  private async syncSessions(): Promise<void> {
    const backend = this.use();
    const desired = this.desired();
    const keep = new Map(desired.map((p) => [p.id, p]));
    for (const s of [...sessions]) {
      const p = keep.get(s.profileId);
      if (p && signature(p) === s.startedWith && s.status !== "error") continue;
      const i = sessions.indexOf(s);
      if (i >= 0) sessions.splice(i, 1);
      if (s.id) await backend.quit(s.id).catch(() => {});
    }
    for (const p of desired) {
      if (sessions.some((s) => s.profileId === p.id)) continue;
      const t: EngineSession = {
        profileId: p.id,
        label: p.label,
        id: 0,
        status: "starting",
        name: p.name,
        message: "",
        multipv: p.multipv,
        canMultiPv: !!multipvName(p.declared),
        view: null,
        startedWith: signature(p),
      };
      sessions.push(t);
      try {
        const id = await backend.start(p.path, startupOptions(p));
        t.id = id;
        const q = this.early.get(id);
        this.early.delete(id);
        for (const e of q ?? []) this.onEvent(id, e);
      } catch (e) {
        t.status = "error";
        t.message = (e as Error).message;
        notify(`エンジン ${p.label} を起動できませんでした: ${(e as Error).message}`, "error");
      }
    }
    sessions.sort((a, b) => desired.findIndex((p) => p.id === a.profileId) - desired.findIndex((p) => p.id === b.profileId));
  }

  /** 開始: 登録の台を起動し (動いていればそのまま)、いまの局面を考え続ける */
  async start(): Promise<void> {
    if (!this.desired().length) {
      engineUi.settingsOpen = true;
      return;
    }
    try {
      this.use();
    } catch (e) {
      engineUi.message = (e as Error).message;
      return;
    }
    engineUi.following = true;
    engineUi.message = "";
    await this.syncSessions();
    this.analyzeNow();
  }

  /** 停止: 考えるのをやめる (結果は残す。エンジンは待機したまま)。 */
  async stop(): Promise<void> {
    clearTimeout(this.timer);
    engineUi.following = false;
    if (!this.backend) return;
    await Promise.all(sessions.filter((s) => s.id && s.status === "searching").map((s) => this.backend!.stop(s.id).catch(() => {})));
  }

  /** 全部終える (欄を閉じる・アプリを終える) */
  async quit(): Promise<void> {
    clearTimeout(this.timer);
    engineUi.following = false;
    engineUi.logFor = null;
    const b = this.backend;
    const had = sessions.length > 0;
    sessions.splice(0, sessions.length);
    this.asked.clear();
    this.early.clear();
    if (b && had) await b.quitAll().catch(() => {});
  }

  /** 登録を変える (登録の画面・検討に使う台の選択)。動いていれば変わった台だけ起動し直す */
  async applySettings(settings: EngineSettings): Promise<void> {
    engineUi.settings = settings;
    saveSettings(settings);
    for (const s of sessions) {
      const p = settings.profiles.find((q) => q.id === s.profileId);
      if (p) {
        s.label = p.label;
        s.multipv = p.multipv;
      }
    }
    if (engineUi.logFor && !settings.profiles.some((p) => p.id === engineUi.logFor)) engineUi.logFor = null;
    if (sessions.length || engineUi.following) {
      await this.syncSessions();
      if (engineUi.following) this.analyzeNow();
    }
  }

  /** 検討に使う台の出し入れ (欄の選択) */
  async setResearch(ids: string[]): Promise<void> {
    await this.applySettings({ ...engineUi.settings, research: ids });
  }

  /** その台の MultiPV だけ変える (探索中なら止めて送り、同じ局面を考え直す) */
  async setMultiPv(profileId: string, n: number): Promise<void> {
    const settings = engineUi.settings;
    const p = settings.profiles.find((q) => q.id === profileId);
    if (!p) return;
    const profile = { ...p, multipv: n };
    engineUi.settings = { ...settings, profiles: settings.profiles.map((q) => (q.id === profileId ? profile : q)) };
    saveSettings(engineUi.settings);
    const s = sessions.find((x) => x.profileId === profileId);
    if (!s) return;
    s.multipv = n;
    s.startedWith = signature(profile);
    if (!s.id || !this.backend) return;
    const mpv = startupOptions(profile).find(([k]) => /multipv$/i.test(k));
    if (mpv) await this.backend.setOptions(s.id, [mpv]).catch(() => {});
  }

  log(profileId: string): Promise<string[]> {
    const s = sessions.find((x) => x.profileId === profileId);
    return this.backend && s?.id ? this.backend.log(s.id) : Promise.resolve([]);
  }

  backendOrNull(): EngineBackend | null {
    try {
      return this.use();
    } catch {
      return null;
    }
  }
}

export const engineController = new EngineController();

/** ツールバーの「検討」: 欄を出す / しまう (しまうときはエンジンを終える) */
export async function toggleEnginePanel(): Promise<void> {
  if (engineUi.open) {
    engineUi.open = false;
    if (candidateOrder.value === "engine") candidateOrder.value = "count";
    await engineController.quit();
  } else {
    engineUi.open = true;
  }
}
