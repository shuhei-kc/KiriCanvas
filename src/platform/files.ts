// ファイルの読み書き (ブラウザ版)。Chrome / Edge では File System Access API で上書き保存でき、
// それ以外のブラウザではファイル選択とダウンロードで代用する。Tauri 版ではここを差し替える。

import type { ReferenceFile } from "../core/formats/referenceBook";
import { baseName, desktopOpenBook, desktopPickReference, desktopPickSave, desktopPickSaveExport, desktopWrite, isDesktop } from "./desktop";
import { pickerStartIn } from "./workFolder";
import { unzipFirst } from "./zip";

interface FileHandleLike {
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: BufferSource | Blob): Promise<void>; close(): Promise<void> }>;
}

export interface FileRef {
  name: string;
  handle?: FileHandleLike;
  /** デスクトップ版: 上書き保存するパス */
  path?: string;
}

type PickerWindow = Window & {
  showOpenFilePicker?: (o: unknown) => Promise<FileHandleLike[]>;
  showSaveFilePicker?: (o: unknown) => Promise<FileHandleLike>;
};

const w = window as PickerWindow;

const BOOK_TYPES = [
  {
    description: "定跡 (.sbk / 連続対局の .sfen)",
    accept: { "application/octet-stream": [".sbk", ".sfen", ".zip"] },
  },
];

const SAVE_TYPES = [{ description: "定跡 (.sbk)", accept: { "application/octet-stream": [".sbk"] } }];

/** .sfen から作った定跡の保存名 (.sbk) */
const sbkName = (name: string) => name.replace(/\.sfen$/i, ".sbk");

const REFERENCE_TYPES = [
  {
    description: "閲覧定跡 (.ybb / .db / .sbk)",
    accept: { "application/octet-stream": [".ybb", ".db", ".sbk"] },
  },
];

/** .zip なら中の .sbk / .sfen を取り出す。 */
async function unwrap(name: string, bytes: Uint8Array): Promise<{ name: string; bytes: Uint8Array }> {
  if (!/\.zip$/i.test(name)) return { name, bytes };
  const inner = await unzipFirst(bytes, (n) => /\.(sbk|sfen)$/i.test(n));
  if (!inner) throw new Error("zip の中に .sbk / .sfen がありません");
  return { name: inner.name.split("/").pop()!, bytes: inner.data };
}

export async function openBookFile(): Promise<{ ref: FileRef; bytes: Uint8Array } | null> {
  const picked = await pickBookFile();
  if (!picked) return null;
  if (!/\.zip$/i.test(picked.ref.name)) return picked;
  const inner = await unwrap(picked.ref.name, picked.bytes);
  // zip から開いたものは上書き保存しない
  return { ref: { name: inner.name }, bytes: inner.bytes };
}

async function pickBookFile(): Promise<{ ref: FileRef; bytes: Uint8Array } | null> {
  if (isDesktop()) {
    const picked = await desktopOpenBook();
    if (!picked) return null;
    // .sfen は .sbk として保存し直すので、元のパスには上書きしない
    const ref: FileRef = /\.sbk$/i.test(picked.path) ? { name: baseName(picked.path), path: picked.path } : { name: baseName(picked.path) };
    return { ref, bytes: picked.bytes };
  }
  if (w.showOpenFilePicker) {
    try {
      // 作業フォルダがあれば、そこから選び始める
      const [handle] = await w.showOpenFilePicker({ types: BOOK_TYPES, multiple: false, startIn: await pickerStartIn() });
      const file = await handle.getFile();
      return { ref: { name: file.name, handle }, bytes: new Uint8Array(await file.arrayBuffer()) };
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return null;
      // 枠の中などで使えなければ、ふつうのファイル選択にする
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".sbk,.sfen,.zip";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      resolve({ ref: { name: file.name }, bytes: new Uint8Array(await file.arrayBuffer()) });
    };
    input.click();
  });
}

/**
 * 閲覧定跡 (.ybb / やねうら王 .db / .sbk) を選ぶ。中身はここでは読まない (数 GB の定跡を必要な所だけ読むため)。
 * 書き換えを追えるよう、できるだけ開き直せる形で返す: デスクトップ版はパス、Chrome / Edge はファイルハンドル。
 * ふつうのファイル選択しか使えないブラウザでは、書き換えられたら開き直してもらう。
 */
export async function pickReferenceFile(): Promise<{ name: string; file: ReferenceFile | File } | null> {
  if (isDesktop()) return desktopPickReference();
  if (w.showOpenFilePicker) {
    try {
      const [handle] = await w.showOpenFilePicker({ multiple: false, types: REFERENCE_TYPES });
      return {
        name: handle.name,
        file: {
          stamp: async () => {
            const f = await handle.getFile();
            return `${f.size}:${f.lastModified}`;
          },
          open: () => handle.getFile(),
        },
      };
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return null;
      // 枠の中などで使えなければ、ふつうのファイル選択にする
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".ybb,.db,.sbk";
    input.onchange = () => {
      const file = input.files?.[0];
      resolve(file ? { name: file.name, file } : null);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** 上書き保存できればして、できなければ保存先を聞く (またはダウンロード)。 */
export async function saveBookFile(bytes: Uint8Array, ref: FileRef, saveAs = false): Promise<FileRef | null> {
  const name = sbkName(ref.name);
  if (isDesktop()) {
    const target = saveAs || !ref.path ? await desktopPickSave(name) : ref.path;
    if (!target) return null;
    await desktopWrite(target, bytes);
    return { name: baseName(target), path: target };
  }
  let handle = saveAs ? undefined : ref.handle;
  if (!handle && w.showSaveFilePicker) {
    try {
      handle = await w.showSaveFilePicker({ suggestedName: sbkName(ref.name), types: SAVE_TYPES, startIn: await pickerStartIn() });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return null;
      throw e;
    }
  }
  if (handle) {
    const writable = await handle.createWritable();
    await writable.write(bytes as unknown as BufferSource);
    await writable.close();
    return { name: handle.name, handle };
  }
  const blob = new Blob([bytes as unknown as BlobPart], { type: "application/octet-stream" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = sbkName(ref.name);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  return { name: a.download };
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 書き出したファイル (やねうら王の定跡) を保存する。保存した名前を返す (やめたら null)。
 * デスクトップ版と Chrome / Edge は保存先を聞き、ほかはダウンロード。
 * dir: 作業フォルダの中の書き出し先 (保存先を聞くとき、そこから選び始める)
 */
export async function saveExportFile(bytes: Uint8Array, name: string, ext: "db" | "ybb" | "txt", dir?: string): Promise<string | null> {
  if (isDesktop()) {
    const target = await desktopPickSaveExport(name, ext, dir);
    if (!target) return null;
    await desktopWrite(target, bytes);
    return baseName(target);
  }
  if (w.showSaveFilePicker) {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: name,
        startIn: await pickerStartIn(dir),
        types: [
          ext === "txt"
            ? { description: "手順の一覧 (.txt / .sfen)", accept: { "text/plain": [".txt", ".sfen"] } }
            : { description: `やねうら王の定跡 (.${ext})`, accept: { "application/octet-stream": [`.${ext}`] } },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(bytes as unknown as BufferSource);
      await writable.close();
      return handle.name;
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return null;
      throw e;
    }
  }
  const blob = new Blob([bytes as unknown as BlobPart], { type: "application/octet-stream" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  return name;
}
