// 作業フォルダの読み書き。デスクトップ版は Rust 側 (src-tauri/src/work.rs)、ブラウザ版は Chrome / Edge のフォルダの許可
// (File System Access API。許可はフォルダのハンドルごと IndexedDB に覚え、次に開いたときは 1 回だけ確認が出る)。
// ほかのブラウザでは使えない (ファイル単体だけ)。
//
// 画面から扱うのは作業フォルダの中の相対パス ("/" 区切り) だけ。

import type { FileRef } from "./files";
import { baseName, invoke, isDesktop } from "./desktop";

export interface FolderBook {
  /** 作業フォルダからの相対パス */
  rel: string;
  size: number;
  /** デスクトップ版: 本当のパス (開いているタブと突き合わせる) */
  path?: string;
}

export interface FolderState {
  /** いまの作業フォルダの名前 (無ければ null) */
  current: string | null;
  /** 見つからない (デスクトップ版: 外付けのディスクを外したなど) */
  missing: boolean;
  /** ブラウザ版: 使う前に許可が要る (ボタンを押してもらう) */
  needsPermission: boolean;
  /** 前に選んだフォルダ (新しい順)。key で切り替える */
  recent: Array<{ key: string; name: string }>;
}

export const NO_FOLDER: FolderState = { current: null, missing: false, needsPermission: false, recent: [] };

// ---- ブラウザ版 (File System Access API) ------------------------------------------------

interface FsHandle {
  kind: "file" | "directory";
  name: string;
  isSameEntry(other: FsHandle): Promise<boolean>;
}
interface FsFile extends FsHandle {
  kind: "file";
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: BufferSource | Blob | string): Promise<void>; close(): Promise<void> }>;
}
interface FsDir extends FsHandle {
  kind: "directory";
  values(): AsyncIterable<FsFile | FsDir>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDir>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFile>;
  queryPermission(o: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(o: { mode: "readwrite" }): Promise<PermissionState>;
}

type DirWindow = Window & { showDirectoryPicker?: (o?: unknown) => Promise<FsDir> };

/** 作業フォルダを使えるか (デスクトップ版、または Chrome / Edge) */
export function workFolderAvailable(): boolean {
  if (isDesktop()) return true;
  const w = window as DirWindow;
  return typeof w.showDirectoryPicker === "function" && typeof indexedDB !== "undefined";
}

const DB_NAME = "kiricanvas";
const STORE = "workFolder";
const RECENT_MAX = 8;

interface Stored {
  current: number | null;
  recent: FsDir[];
}

function idb<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const req = f(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => {
        resolve(req.result);
        db.close();
      };
      req.onerror = () => {
        reject(req.error);
        db.close();
      };
    };
  });
}

const loadStored = async (): Promise<Stored> => (await idb<Stored | undefined>("readonly", (s) => s.get("state"))) ?? { current: null, recent: [] };
const store = (v: Stored) => idb("readwrite", (s) => s.put(v, "state"));

/** いま使える (許可のある) 作業フォルダのハンドル */
let activeDir: FsDir | null = null;

async function browserState(st: Stored): Promise<FolderState> {
  const cur = st.current === null ? null : st.recent[st.current] ?? null;
  let needsPermission = false;
  activeDir = null;
  if (cur) {
    const p = await cur.queryPermission({ mode: "readwrite" }).catch(() => "denied" as PermissionState);
    if (p === "granted") activeDir = cur;
    else needsPermission = true;
  }
  return { current: cur?.name ?? null, missing: false, needsPermission, recent: st.recent.map((h, i) => ({ key: String(i), name: h.name })) };
}

async function remember(st: Stored, dir: FsDir): Promise<Stored> {
  const rest: FsDir[] = [];
  for (const h of st.recent) if (!(await h.isSameEntry(dir).catch(() => false))) rest.push(h);
  const next = { current: 0, recent: [dir, ...rest].slice(0, RECENT_MAX) };
  await store(next);
  return next;
}

async function dirAt(rel: string, create = false): Promise<FsDir> {
  if (!activeDir) throw new Error("作業フォルダがありません");
  let d = activeDir;
  for (const seg of rel.split("/").filter(Boolean)) {
    if (seg === ".." || seg === ".") throw new Error("作業フォルダの外は扱えません");
    d = await d.getDirectoryHandle(seg, { create });
  }
  return d;
}

async function fileAt(rel: string): Promise<FsFile> {
  const parts = rel.split("/");
  const name = parts.pop()!;
  return (await dirAt(parts.join("/"))).getFileHandle(name);
}

const LIST_DEPTH = 4;
const SETTINGS_DIR = "settings";

async function browserList(): Promise<FolderBook[]> {
  const out: FolderBook[] = [];
  const walk = async (d: FsDir, prefix: string, depth: number) => {
    for await (const h of d.values()) {
      if (h.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${h.name}` : h.name;
      if (h.kind === "directory") {
        if (depth < LIST_DEPTH && !(depth === 1 && h.name === SETTINGS_DIR)) await walk(h, rel, depth + 1);
      } else if (/\.sbk$/i.test(h.name)) out.push({ rel, size: (await h.getFile()).size });
    }
  };
  if (!activeDir) throw new Error("作業フォルダがありません");
  await walk(activeDir, "", 1);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

async function writeTo(f: FsFile, data: Uint8Array | string): Promise<void> {
  const w = await f.createWritable();
  await w.write(typeof data === "string" ? data : (data as unknown as BufferSource));
  await w.close();
}

// ---- デスクトップ版 ----------------------------------------------------------------------

interface DesktopView {
  current: string | null;
  name: string | null;
  missing: boolean;
  recent: Array<{ path: string; name: string }>;
}

const fromDesktop = (v: DesktopView): FolderState => ({
  current: v.name,
  missing: v.missing,
  needsPermission: false,
  recent: v.recent.map((r) => ({ key: r.path, name: r.name })),
});

async function desktopWriteExport(dir: string, name: string, bytes: Uint8Array): Promise<void> {
  const { invoke: raw } = await import("@tauri-apps/api/core");
  await raw("work_write_export", bytes, { headers: { dir: encodeURIComponent(dir), name: encodeURIComponent(name) } }).catch((e: unknown) => {
    throw e instanceof Error ? e : new Error(String(e));
  });
}

// ---- 共通の口 ----------------------------------------------------------------------------

/** 起動時: 前に使っていた作業フォルダ */
export async function restoreFolder(): Promise<FolderState> {
  if (!workFolderAvailable()) return NO_FOLDER;
  if (isDesktop()) return fromDesktop(await invoke<DesktopView>("work_folders"));
  return browserState(await loadStored());
}

/** フォルダを選んで作業フォルダにする (やめたら null) */
export async function pickFolder(): Promise<FolderState | null> {
  if (isDesktop()) {
    const v = await invoke<DesktopView | null>("work_folder_pick");
    return v ? fromDesktop(v) : null;
  }
  let dir: FsDir;
  try {
    dir = await (window as DirWindow).showDirectoryPicker!({ mode: "readwrite", id: "kiricanvas-work" });
  } catch (e) {
    if ((e as DOMException).name === "AbortError") return null;
    throw e;
  }
  return browserState(await remember(await loadStored(), dir));
}

/** 前に選んだフォルダへ切り替える。ブラウザ版は許可を聞く (ボタンを押したときに呼ぶ) */
export async function useFolder(key: string): Promise<FolderState> {
  if (isDesktop()) return fromDesktop(await invoke<DesktopView>("work_folder_use", { path: key }));
  const st = await loadStored();
  const dir = st.recent[Number(key)];
  if (!dir) throw new Error("前に選んだフォルダではありません");
  if ((await dir.requestPermission({ mode: "readwrite" })) !== "granted") throw new Error("フォルダを使う許可がありません");
  return browserState(await remember(st, dir));
}

/** ブラウザ版: いまの作業フォルダを使う許可を聞く (ボタンを押したときに呼ぶ) */
export async function grantFolder(): Promise<FolderState> {
  const st = await loadStored();
  const cur = st.current === null ? null : st.recent[st.current];
  if (cur && (await cur.requestPermission({ mode: "readwrite" })) !== "granted") throw new Error("フォルダを使う許可がありません");
  return browserState(st);
}

/** 作業フォルダを外す (ファイル単体の使い方に戻る)。前に選んだものとしては覚えておく */
export async function forgetFolder(): Promise<FolderState> {
  if (isDesktop()) return fromDesktop(await invoke<DesktopView>("work_folder_forget"));
  const st = await loadStored();
  const next = { ...st, current: null };
  await store(next);
  return browserState(next);
}

export async function listBooks(): Promise<FolderBook[]> {
  if (isDesktop()) return invoke<FolderBook[]>("work_list");
  return browserList();
}

/** 作業フォルダの定跡を開く (上書き保存できる形で) */
export async function readFolderBook(rel: string): Promise<{ ref: FileRef; bytes: Uint8Array }> {
  if (isDesktop()) {
    const path = await invoke<string>("work_open_book", { rel });
    const buf = await invoke<ArrayBuffer>("read_file", { path });
    return { ref: { name: baseName(path), path }, bytes: new Uint8Array(buf) };
  }
  const handle = await fileAt(rel);
  const file = await handle.getFile();
  return { ref: { name: file.name, handle }, bytes: new Uint8Array(await file.arrayBuffer()) };
}

/** settings/kiricanvas.json の中身 (無ければ null) */
export async function readSettingsText(): Promise<string | null> {
  if (isDesktop()) return invoke<string | null>("work_settings_read");
  try {
    return await (await (await dirAt(SETTINGS_DIR)).getFileHandle("kiricanvas.json")).getFile().then((f) => f.text());
  } catch (e) {
    if ((e as DOMException).name === "NotFoundError") return null;
    throw e;
  }
}

export async function writeSettingsText(text: string): Promise<void> {
  if (isDesktop()) return invoke("work_settings_write", { text });
  await writeTo(await (await dirAt(SETTINGS_DIR, true)).getFileHandle("kiricanvas.json", { create: true }), text);
}

/** 書き出し先のフォルダにあるファイルの名前 (無ければ空) */
export async function exportDirNames(dir: string): Promise<string[]> {
  if (isDesktop()) return invoke<string[]>("work_export_names", { dir });
  let d: FsDir;
  try {
    d = await dirAt(dir);
  } catch (e) {
    if ((e as DOMException).name === "NotFoundError") return [];
    throw e;
  }
  const names: string[] = [];
  for await (const h of d.values()) if (h.kind === "file") names.push(h.name);
  return names.sort();
}

/** 書き出したものを書き出し先に置く (フォルダが無ければ作る。同じ名前は置き換える) */
export async function writeExportFile(dir: string, name: string, bytes: Uint8Array): Promise<void> {
  if (!/^[^\\/]+\.(db|ybb)$/i.test(name) || name.startsWith(".")) throw new Error(`書き出せない名前です: ${name}`);
  if (isDesktop()) return desktopWriteExport(dir, name, bytes);
  await writeTo(await (await dirAt(dir, true)).getFileHandle(name, { create: true }), bytes);
}

/** ブラウザ版: ファイルを選ぶ画面をどこから始めるか (作業フォルダ、あれば書き出し先) */
export async function pickerStartIn(dir?: string): Promise<unknown> {
  if (!activeDir) return undefined;
  if (dir) {
    try {
      return await dirAt(dir);
    } catch {
      // 書き出し先がまだ無ければ作業フォルダから
    }
  }
  return activeDir;
}

/** ブラウザ版: 同じファイルか (開いているタブと突き合わせる) */
export async function sameFile(a: unknown, b: unknown): Promise<boolean> {
  if (!a || !b) return false;
  return (a as FsHandle).isSameEntry(b as FsHandle).catch(() => false);
}

/** ブラウザ版: 作業フォルダの中のファイルのハンドル (開いているタブと突き合わせる) */
export async function folderFileHandle(rel: string): Promise<unknown> {
  return isDesktop() ? undefined : fileAt(rel).catch(() => undefined);
}
