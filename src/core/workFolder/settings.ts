// 作業フォルダの個人用の設定 (settings/kiricanvas.json)。無ければ既定値。手で書いても壊れない形:
//
//   {
//     "naming": "{priority:3}_{side}_{name}",
//     "export": { "dir": "書き出し", "format": "db", "unknownDepth": 32, "depthOverride": null }
//   }
//
// - 知らない項目は書き直しても残す (手で足したもの・これから足す項目を消さない)
// - 読めない値はその項目だけ既定値にして、理由を返す

import { DEFAULT_UNKNOWN_DEPTH, MAX_DEPTH, type YaneFormat } from "../formats/yaneExport";

export const SETTINGS_PATH = "settings/kiricanvas.json";
export const DEFAULT_EXPORT_DIR = "書き出し";

export interface WorkSettings {
  /** 定跡の名前の規則 (naming.ts)。null = 名前から何も読まない */
  naming: string | null;
  /** 書き出し先 (作業フォルダからの相対パス) */
  exportDir: string;
  exportFormat: YaneFormat;
  /** 深さの分からない手 (解析結果が無い、または記録の深さが 0) に書く深さ */
  unknownDepth: number;
  /** 指定すれば、すべての手の深さをこの値で上書きする (null = 上書きしない) */
  depthOverride: number | null;
}

export const DEFAULT_SETTINGS: WorkSettings = {
  naming: null,
  exportDir: DEFAULT_EXPORT_DIR,
  exportFormat: "db",
  unknownDepth: DEFAULT_UNKNOWN_DEPTH,
  depthOverride: null,
};

/** 深さとして書ける値か (0〜65535 の整数) */
export const isDepth = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_DEPTH;

export interface LoadedSettings {
  settings: WorkSettings;
  /** ファイルの中身そのまま (書き直すときに知らない項目を残すため) */
  raw: Record<string, unknown>;
  /** 読めなかったところ (無ければ空) */
  problems: string[];
}

/** 作業フォルダの中の相対パスか (外へ出ない・絶対パスでない) */
export function isInsidePath(p: string): boolean {
  if (!p || /^[\\/]/.test(p) || /^[a-zA-Z]:/.test(p)) return false;
  return p.split(/[\\/]/).every((seg) => seg !== "..");
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function loadSettings(text: string | null): LoadedSettings {
  const settings = { ...DEFAULT_SETTINGS };
  if (text === null) return { settings, raw: {}, problems: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { settings, raw: {}, problems: [`JSON として読めません (${(e as Error).message})`] };
  }
  if (!isObject(raw)) return { settings, raw: {}, problems: ["中身が { … } ではありません"] };
  const problems: string[] = [];
  if (raw.naming !== undefined && raw.naming !== null) {
    if (typeof raw.naming === "string" && raw.naming.trim()) settings.naming = raw.naming.trim();
    else problems.push("naming は文字列で書いてください");
  }
  const ex = raw.export;
  if (ex !== undefined) {
    if (!isObject(ex)) problems.push("export は { … } で書いてください");
    else {
      if (ex.dir !== undefined) {
        if (typeof ex.dir === "string" && isInsidePath(ex.dir.trim())) settings.exportDir = ex.dir.trim();
        else problems.push("export.dir は作業フォルダの中の相対パスで書いてください");
      }
      if (ex.format !== undefined) {
        if (ex.format === "db" || ex.format === "ybb") settings.exportFormat = ex.format;
        else problems.push('export.format は "db" か "ybb" です');
      }
      if (ex.unknownDepth !== undefined) {
        if (isDepth(ex.unknownDepth)) settings.unknownDepth = ex.unknownDepth;
        else problems.push(`export.unknownDepth は 0〜${MAX_DEPTH} の整数です`);
      }
      if (ex.depthOverride !== undefined && ex.depthOverride !== null) {
        if (isDepth(ex.depthOverride)) settings.depthOverride = ex.depthOverride;
        else problems.push(`export.depthOverride は 0〜${MAX_DEPTH} の整数か null です`);
      }
    }
  }
  return { settings, raw, problems };
}

/** 設定を書く。知らない項目は残す。既定値のままの項目も書く (どこを変えられるか見えるように) */
export function saveSettings(raw: Record<string, unknown>, s: WorkSettings): string {
  const out: Record<string, unknown> = { ...raw };
  if (s.naming) out.naming = s.naming;
  else delete out.naming;
  const ex = isObject(raw.export) ? { ...raw.export } : {};
  ex.dir = s.exportDir;
  ex.format = s.exportFormat;
  ex.unknownDepth = s.unknownDepth;
  ex.depthOverride = s.depthOverride;
  out.export = ex;
  return JSON.stringify(out, null, 2) + "\n";
}
