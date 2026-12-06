// エンジンの登録 (複数。アプリ全体の設定として、この端末に覚える)。
//
// - 1 つの登録 = 実行ファイル + 表示名 + 設定。同じ実行ファイルを設定違いで何度でも登録できる (表示名で見分ける)
// - 検討で使う登録 (research) は順に並べ、先頭が主エンジン (候補手の表の列・矢印に使う)。ShogiHome と同じく最大 4 台
// - エンジンが申告した設定 (declared) を画面で編集し、申告の既定値と違うものだけを送る (ShogiHome は全部送る)
// - 検討で必ず送るもの: USI_Ponder=false (仕様で GUI が送る)、MultiPV (エンジンの名前に合わせる)、
//   エンジン自身の定跡を切る (USI_OwnBook / OwnBook = false。旧版と同じ。外せる)
// - フォルダの設定ファイル (engine_options.txt など) は、やねうら王が GUI の値を上書きするので、注釈として持つ (送る値は変えない)

import type { EngineInfo, OptionEntry, OptionFile, UsiOption } from "./types";

export interface EngineProfile {
  /** 登録の番号 (この端末の中だけで一意) */
  id: string;
  /** 表示名 (既定は id name) */
  label: string;
  /** 実行ファイル (Rust 側が許したもの) */
  path: string;
  /** id name (申告が無ければファイル名) */
  name: string;
  /** 申告した設定の一覧 (登録のときに usi で受け取ったもの) */
  declared: UsiOption[];
  /** 画面で変えた値 (申告の既定と違うものだけ) */
  values: Record<string, string>;
  /** 読み筋の数 */
  multipv: number;
  /** 1 局面あたりの最大秒数 (null = 止めるまで) */
  maxSeconds: number | null;
  /** エンジン自身の定跡を切る (仮) */
  ownBookOff: boolean;
  /** フォルダにあった設定ファイル (注釈用。登録のときに見たもの) */
  optionFiles: OptionFile[];
}

export interface EngineSettings {
  profiles: EngineProfile[];
  /** 検討で使う登録の id (順に。先頭が主エンジン) */
  research: string[];
}

export const MULTIPV_MAX = 10;
export const RESEARCH_MAX = 4;

export function emptySettings(): EngineSettings {
  return { profiles: [], research: [] };
}

export function newProfileId(existing: readonly EngineProfile[]): string {
  let n = 0;
  for (const p of existing) {
    const m = /^e(\d+)$/.exec(p.id);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `e${n + 1}`;
}

export function emptyProfile(id = "e1"): EngineProfile {
  return { id, label: "", path: "", name: "", declared: [], values: {}, multipv: 3, maxSeconds: null, ownBookOff: true, optionFiles: [] };
}

/** 申告の一覧から MultiPV の設定の名前 (MultiPV か USI_MultiPV。無ければ null) */
export function multipvName(declared: readonly UsiOption[]): string | null {
  return declared.find((o) => o.name === "MultiPV")?.name ?? declared.find((o) => /^(usi_)?multipv$/i.test(o.name))?.name ?? null;
}

/** 値を型に合わせて整える (spin は整数で min〜max、check は true/false、combo は var のどれか)。合わなければ null */
export function normalizeValue(opt: UsiOption, value: string): string | null {
  const v = value.trim();
  switch (opt.type) {
    case "check":
      return v === "true" || v === "false" ? v : null;
    case "spin": {
      if (!/^-?\d+$/.test(v)) return null;
      let n = Number(v);
      if (opt.min !== null) n = Math.max(opt.min, n);
      if (opt.max !== null) n = Math.min(opt.max, n);
      return String(n);
    }
    case "combo":
      return opt.vars.length === 0 || opt.vars.includes(v) ? v : null;
    case "button":
      return null;
    default:
      return value;
  }
}

const fileName = (path: string): string => path.split(/[\\/]/).pop() || path;

/**
 * 登録のときに: 申告を受け取って登録を作る。previous があれば (同じ実行ファイルなら) 値と表示名を引き継ぎ、
 * まだある設定の分だけ値を残す
 */
export function profileFromInfo(path: string, info: EngineInfo, previous: EngineProfile | null, id?: string, optionFiles: OptionFile[] = []): EngineProfile {
  const base = previous && previous.path === path ? previous : emptyProfile(id ?? previous?.id ?? "e1");
  const names = new Set(info.options.map((o) => o.name));
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(base.values)) if (names.has(k)) values[k] = v;
  const name = info.name || fileName(path);
  return { ...base, id: id ?? base.id, path, name, label: previous?.label || name, declared: info.options, values, optionFiles };
}

/** 同じ登録をもう 1 つ (設定違いを作るため)。表示名に (2) などを付ける */
export function duplicateProfile(p: EngineProfile, all: readonly EngineProfile[]): EngineProfile {
  const id = newProfileId(all);
  const base = p.label.replace(/ \(\d+\)$/, "");
  let n = 2;
  while (all.some((q) => q.label === `${base} (${n})`)) n++;
  return { ...JSON.parse(JSON.stringify(p)), id, label: `${base} (${n})` };
}

/** フォルダの設定ファイルがこの設定を上書きするなら、その値とファイル (後のファイルが勝つ) */
export function overriddenBy(files: readonly OptionFile[], name: string): (OptionEntry & { file: string }) | null {
  let found: (OptionEntry & { file: string }) | null = null;
  for (const f of files) for (const e of f.entries) if (e.name === name) found = { ...e, file: f.file };
  return found;
}

/**
 * 起動のときに送る設定 (usiok の後、isready の前)。順番: 画面で変えた値 → 検討で必ず送るもの。
 * Threads は Rust 側でも論理 CPU の数までに抑える
 */
export function startupOptions(profile: EngineProfile): Array<[string, string]> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(profile.values)) {
    const opt = profile.declared.find((o) => o.name === k);
    const nv = opt ? normalizeValue(opt, v) : v;
    if (nv !== null) out.set(k, nv);
  }
  out.set("USI_Ponder", "false");
  const mpv = multipvName(profile.declared);
  if (mpv) out.set(mpv, String(Math.max(1, Math.min(MULTIPV_MAX, profile.multipv))));
  if (profile.ownBookOff) {
    for (const o of profile.declared) if (/^(usi_)?ownbook$/i.test(o.name) && o.type === "check") out.set(o.name, "false");
  }
  return [...out.entries()];
}

/** 検討で使う登録 (research の順。無い id は飛ばし、最大 RESEARCH_MAX) */
export function researchProfiles(s: EngineSettings): EngineProfile[] {
  const out: EngineProfile[] = [];
  for (const id of s.research) {
    const p = s.profiles.find((q) => q.id === id);
    if (p && !out.includes(p)) out.push(p);
    if (out.length >= RESEARCH_MAX) break;
  }
  return out;
}

const KEY = "kiricanvas.engines";
/** 以前の 1 つだけの登録 (読めたら移す) */
const OLD_KEY = "kiricanvas.engine";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function sanitizeProfile(p: Partial<EngineProfile>, fallbackId: string): EngineProfile | null {
  if (typeof p.path !== "string" || !p.path) return null;
  const e = emptyProfile(typeof p.id === "string" && p.id ? p.id : fallbackId);
  const name = typeof p.name === "string" ? p.name : fileName(p.path);
  return {
    id: e.id,
    label: typeof p.label === "string" && p.label ? p.label : name,
    path: p.path,
    name,
    declared: Array.isArray(p.declared) ? p.declared : [],
    values: p.values && typeof p.values === "object" ? p.values : {},
    multipv: Number.isInteger(p.multipv) && p.multipv! >= 1 ? Math.min(MULTIPV_MAX, p.multipv!) : e.multipv,
    maxSeconds: p.maxSeconds === null || (typeof p.maxSeconds === "number" && p.maxSeconds > 0) ? (p.maxSeconds ?? null) : e.maxSeconds,
    ownBookOff: typeof p.ownBookOff === "boolean" ? p.ownBookOff : e.ownBookOff,
    optionFiles: Array.isArray(p.optionFiles) ? p.optionFiles : [],
  };
}

export function loadSettings(storage: Store | undefined = globalThis.localStorage): EngineSettings {
  try {
    const raw = storage?.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<EngineSettings>;
      const profiles: EngineProfile[] = [];
      for (const p of Array.isArray(v.profiles) ? v.profiles : []) {
        const q = sanitizeProfile(p ?? {}, newProfileId(profiles));
        if (q && !profiles.some((x) => x.id === q.id)) profiles.push(q);
      }
      const research = (Array.isArray(v.research) ? v.research : []).filter((id): id is string => typeof id === "string" && profiles.some((p) => p.id === id));
      return { profiles, research: research.length || !profiles.length ? research : [profiles[0].id] };
    }
    // 以前の形 (1 つだけ) から移す
    const old = storage?.getItem(OLD_KEY);
    if (old) {
      const p = sanitizeProfile(JSON.parse(old) as Partial<EngineProfile>, "e1");
      if (p) return { profiles: [p], research: [p.id] };
    }
  } catch {
    // 壊れていれば既定
  }
  return emptySettings();
}

export function saveSettings(settings: EngineSettings, storage: Store | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(KEY, JSON.stringify(settings));
    storage?.removeItem(OLD_KEY);
  } catch {
    // 覚えられなくても、開いている間は効く
  }
}
