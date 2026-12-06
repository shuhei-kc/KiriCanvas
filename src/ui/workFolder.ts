// 作業フォルダの状態 (画面用)。使わない人には何も増えない: 作業フォルダを選ばなければ、ファイル単体で開く・保存する。
// 選んだら、次からはそこで始まる (開く・保存・書き出しの既定の場所)。中身は普通のファイルだけ (定跡は .sbk のまま)。

import { reactive } from "vue";
import { type NameInfo, type NamingRule, parseNaming, readName } from "../core/workFolder/naming";
import { DEFAULT_SETTINGS, type WorkSettings, loadSettings, saveSettings } from "../core/workFolder/settings";
import {
  type FolderBook,
  type FolderState,
  NO_FOLDER,
  forgetFolder,
  grantFolder,
  listBooks,
  pickFolder,
  readSettingsText,
  restoreFolder,
  useFolder,
  workFolderAvailable,
  writeSettingsText,
} from "../platform/workFolder";
import { notify } from "./session";

export const work = reactive({
  available: false,
  folder: NO_FOLDER as FolderState,
  settings: { ...DEFAULT_SETTINGS } as WorkSettings,
  /** 設定ファイルの中身 (書き直すとき、知らない項目を残すため) */
  settingsRaw: {} as Record<string, unknown>,
  /** 設定ファイルの読めなかったところ */
  settingsProblems: [] as string[],
  books: [] as FolderBook[],
  loading: false,
});

/** 作業フォルダを使っているか (許可も済んでいる) */
export const workActive = (): boolean => !!work.folder.current && !work.folder.missing && !work.folder.needsPermission;

async function apply(state: FolderState): Promise<void> {
  work.folder = state;
  work.books = [];
  work.settings = { ...DEFAULT_SETTINGS };
  work.settingsRaw = {};
  work.settingsProblems = [];
  if (workActive()) await refreshWorkFolder();
}

async function guarded(f: () => Promise<FolderState | null>): Promise<void> {
  try {
    const s = await f();
    if (s) await apply(s);
  } catch (e) {
    notify(`作業フォルダ: ${(e as Error).message}`, "error");
  }
}

export async function restoreWorkFolder(): Promise<void> {
  work.available = workFolderAvailable();
  if (work.available) await guarded(restoreFolder);
}

export const pickWorkFolder = () => guarded(pickFolder);
export const switchWorkFolder = (key: string) => guarded(() => useFolder(key));
export const grantWorkFolder = () => guarded(grantFolder);
export const forgetWorkFolder = () => guarded(forgetFolder);

/** 設定と定跡の一覧を読み直す */
export async function refreshWorkFolder(): Promise<void> {
  if (!workActive()) return;
  work.loading = true;
  try {
    const loaded = loadSettings(await readSettingsText());
    work.settings = loaded.settings;
    work.settingsRaw = loaded.raw;
    work.settingsProblems = loaded.problems;
    work.books = await listBooks();
  } catch (e) {
    notify(`作業フォルダを読めませんでした: ${(e as Error).message}`, "error");
  } finally {
    work.loading = false;
  }
}

/** 設定を書く (知らない項目は残す) */
export async function saveWorkSettings(next: WorkSettings): Promise<boolean> {
  try {
    const text = saveSettings(work.settingsRaw, next);
    await writeSettingsText(text);
    const loaded = loadSettings(text);
    work.settings = loaded.settings;
    work.settingsRaw = loaded.raw;
    work.settingsProblems = loaded.problems;
    return true;
  } catch (e) {
    notify(`設定を書けませんでした: ${(e as Error).message}`, "error");
    return false;
  }
}

/** いまの名前の規則 (無い・読めなければ null) */
export function namingRule(): NamingRule | null {
  if (!workActive() || !work.settings.naming) return null;
  const r = parseNaming(work.settings.naming);
  return typeof r === "string" ? null : r;
}

/** 名前の規則で、ファイルの名前から優先度・手番を読む (規則が無い・合わなければ null) */
export function nameInfo(fileName: string): NameInfo | null {
  const r = namingRule();
  return r ? readName(r, fileName) : null;
}
