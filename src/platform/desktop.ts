// デスクトップ版 (Tauri) の口。ブラウザ版では isDesktop() が false で、ここは使わない。
// Rust 側のコマンドは src-tauri/src/lib.rs。

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { ReferenceBlob, ReferenceFile } from "../core/formats/referenceBook";

export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  // Rust 側のエラーは文字列で返る
  return tauriInvoke<T>(cmd, args).catch((e: unknown) => {
    throw e instanceof Error ? e : new Error(String(e));
  });
}

export const baseName = (path: string): string => path.split(/[\\/]/).pop() ?? path;

/** 定跡を選んで開く (パスつき。上書き保存に使う)。 */
export async function desktopOpenBook(): Promise<{ path: string; bytes: Uint8Array } | null> {
  const path = await invoke<string | null>("pick_open_book");
  if (!path) return null;
  const buf = await invoke<ArrayBuffer>("read_file", { path });
  return { path, bytes: new Uint8Array(buf) };
}

export function desktopPickSave(suggested: string): Promise<string | null> {
  return invoke<string | null>("pick_save_book", { suggested });
}

/** dir: 作業フォルダの中の書き出し先 (そこから選び始める) */
export function desktopPickSaveExport(suggested: string, ext: "db" | "ybb" | "txt", dir?: string): Promise<string | null> {
  return invoke<string | null>("pick_save_export", { suggested, ext, dir: dir ?? null });
}

export async function desktopWrite(path: string, bytes: Uint8Array): Promise<void> {
  await tauriInvoke("write_file", bytes, { headers: { path: encodeURIComponent(path) } }).catch((e: unknown) => {
    throw e instanceof Error ? e : new Error(String(e));
  });
}

export function desktopPickFolder(): Promise<string | null> {
  return invoke<string | null>("pick_folder");
}

/** 環境変数 KIRICANVAS_KC2_FOLDER で渡された data フォルダ (開発・確認用) */
export function desktopDefaultFolder(): Promise<string | null> {
  return invoke<string | null>("kc_default_folder");
}

/**
 * パスで読む閲覧定跡。範囲を読むたびに開くので、書き換えられても、いまの中身が読める
 * (ファイル選択の File は選んだ時点の中身に縛られ、書き換えられると読めなくなる)。
 */
export function desktopReferenceFile(path: string): ReferenceFile {
  const stat = () => invoke<{ size: number; modified: number }>("file_stat", { path });
  return {
    stamp: async () => {
      const s = await stat();
      return `${s.size}:${s.modified}`;
    },
    open: async (): Promise<ReferenceBlob> => {
      const { size } = await stat();
      return {
        size,
        slice: (start, end) => ({
          arrayBuffer: () => invoke<ArrayBuffer>("read_range", { path, offset: start, length: end - start }),
        }),
      };
    },
  };
}

export async function desktopPickReference(): Promise<{ name: string; file: ReferenceFile } | null> {
  const path = await invoke<string | null>("pick_reference_file");
  return path ? { name: baseName(path), file: desktopReferenceFile(path) } : null;
}

export interface DbSlot {
  slot: "public" | "private" | "sfen";
  file: string;
  path: string;
  exists: boolean;
}

/** KC2 の data フォルダの中の DB (Public = csa.db / Private = private.db / .sfen = sfen.db)。 */
export function desktopSlots(folder: string): Promise<DbSlot[]> {
  return invoke<DbSlot[]>("kc_slots", { folder });
}

/** 対局ページなどを開く。デスクトップ版は既定のブラウザで。 */
export function openExternal(url: string): void {
  if (isDesktop()) void invoke("open_url", { url }).catch(() => {});
  else window.open(url, "_blank", "noopener");
}
