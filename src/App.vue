<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { NODE_BODY, NODE_MERGE, nodeMoves } from "./core/book/unfold";
import { invoke, isDesktop } from "./platform/desktop";
import { exportUsiLines } from "./core/formats/usiLines";
import { type FileRef, copyToClipboard, openBookFile, saveBookFile, saveExportFile } from "./platform/files";
import BoardView from "./ui/BoardView.vue";
import ConfirmDialog from "./ui/ConfirmDialog.vue";
import { askConfirm, confirmState } from "./ui/confirm";
import ContextMenu, { type MenuItem } from "./ui/ContextMenu.vue";
import KifuPanel from "./ui/KifuPanel.vue";
import AboutDialog from "./ui/AboutDialog.vue";
import ExportDialog from "./ui/ExportDialog.vue";
import NewPositionDialog from "./ui/NewPositionDialog.vue";
import WorkFolderDialog from "./ui/WorkFolderDialog.vue";
import { grantWorkFolder, restoreWorkFolder, work, workActive } from "./ui/workFolder";
import { readFolderBook } from "./platform/workFolder";
import PasteDialog from "./ui/PasteDialog.vue";
import { RIGHT_DEFAULT, clampBottom, clampLeft, clampRight, narrowLayout, paneLayout, resetLayout } from "./ui/layout";
import { addTopCandidates, expandFromReference } from "./ui/referenceActions";
import ReferencePanel from "./ui/ReferencePanel.vue";
import SidePanel from "./ui/SidePanel.vue";
import Splitter from "./ui/Splitter.vue";
import TabBar from "./ui/TabBar.vue";
import { addTab, anyModified, findTab, selectTab, tabs } from "./ui/tabs";
import TreeView from "./ui/TreeView.vue";
import { COPY_LABELS, type CopyKind, Session, dismissMessage, newSession, notify, session, ui } from "./ui/session";
import { debugFakeEngine, engineAvailable, setEngineBackend } from "./platform/engine";
import { engineController, engineUi, toggleEnginePanel } from "./ui/engine";
import EnginePanel from "./ui/EnginePanel.vue";
import EngineSettingsDialog from "./ui/EngineSettingsDialog.vue";
import FloatingBox from "./ui/FloatingBox.vue";
import ExternalToolsDialog from "./ui/ExternalToolsDialog.vue";
import { followStarted, loadTools, onFollowMessage, runExternalTool, startFollow, stopFollow, toolsUi } from "./ui/tools";
import { type ExternalTool, toolsAvailable } from "./platform/tools";

const tree = ref<InstanceType<typeof TreeView>>();
const menu = ref<{ x: number; y: number; items: MenuItem[] } | null>(null);
const pasting = ref(false);
const exporting = ref(false);
const folderOpen = ref(false);
const aboutOpen = ref(false);
const newPositionOpen = ref(false);
/** エンジン検討を使えるか (デスクトップ版。ブラウザ版は ?debug の偽エンジンだけ) */
const engineOk = engineAvailable();

const status = computed(() => {
  void ui.revision;
  const s = session.value;
  return {
    canUndo: s.history.canUndo,
    canRedo: s.history.canRedo,
    modified: s.modified,
    name: s.name,
  };
});

const main = ref<HTMLElement>();
const leftPane = ref<HTMLElement>();
const sidePane = ref<HTMLElement>();
const narrow = narrowLayout;

// 区切りの位置。動かしていなければ既定の配置 (窓の大きさに合わせて変わる)
const gridStyle = computed(() => {
  if (narrow.value) return {};
  const l = paneLayout;
  const left = l.left === null ? "minmax(320px, 32%)" : `minmax(320px, min(${l.left}px, calc(100% - 420px)))`;
  const right = l.rightMinimized ? "0" : `min(${l.right ?? RIGHT_DEFAULT}px, calc(100% - 540px))`;
  const bottom = l.bottomMinimized ? "23px" : l.bottom === null ? "clamp(170px, 34%, 340px)" : `min(${l.bottom}px, calc(100% - 120px))`;
  return {
    gridTemplateColumns: `${left} 5px minmax(200px, 1fr) ${l.rightMinimized ? "18px" : "5px"} ${right}`,
    gridTemplateRows: `auto minmax(0, 1fr) ${l.bottomMinimized ? "15px" : "5px"} ${bottom}`,
  };
});

function moveLeft(x: number): void {
  const m = main.value!.getBoundingClientRect();
  paneLayout.left = clampLeft(x - m.left, m.width, sidePane.value!.getBoundingClientRect().width);
}

// 最小化から戻すときは、ドラッグを始める前の大きさへ
let before: { right: number | null; bottom: number | null } = { right: null, bottom: null };
const rememberSizes = () => (before = { right: paneLayout.right, bottom: paneLayout.bottom });

function moveRight(x: number): void {
  const m = main.value!.getBoundingClientRect();
  const w = clampRight(m.right - x, m.width, leftPane.value!.getBoundingClientRect().width);
  paneLayout.rightMinimized = w === null;
  paneLayout.right = w ?? before.right;
}

function moveBottom(_x: number, y: number): void {
  const m = main.value!.getBoundingClientRect();
  const h = clampBottom(m.bottom - y, m.height);
  paneLayout.bottomMinimized = h === null;
  paneLayout.bottom = h ?? before.bottom;
}

async function confirmDiscard(): Promise<boolean> {
  return !anyModified() || (await askConfirm("保存していない変更があります。破棄しますか？", "破棄"));
}

/** 読み込みの段階を表示し、描き直す暇を作る (大きな定跡で固まって見えないように)。 */
async function progress(stage: string): Promise<void> {
  ui.busy = stage;
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

async function openFile(): Promise<void> {
  await openPicked(() => openBookFile());
}

/** 作業フォルダの定跡を開く */
async function openFromFolder(rel: string): Promise<void> {
  folderOpen.value = false;
  await openPicked(() => readFolderBook(rel));
}

async function openPicked(pick: () => Promise<{ ref: FileRef; bytes: Uint8Array } | null>): Promise<void> {
  try {
    const picked = await pick();
    if (!picked) return;
    const already = await findTab(picked.ref);
    if (already) {
      selectTab(already);
      notify(`${picked.ref.name} はもう開いています`);
      return;
    }
    const t0 = performance.now();
    addTab(await Session.load(picked.ref.name, picked.bytes, picked.ref, progress));
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    // .sfen は読み込みの中で、件数つきで知らせている
    if (!/\.sfen$/i.test(picked.ref.name)) notify(`${picked.ref.name} を開きました (局面 ${session.value.book.stateCount}、${sec} 秒)`);
  } catch (e) {
    notify(`開けませんでした: ${(e as Error).message}`, "error");
  } finally {
    ui.busy = "";
  }
}

function newBook(): void {
  addTab(newSession());
}

/** 局面を指定して新規: その局面を開始局面にした空の定跡を、新しいタブで開く */
function newBookFrom(sfen: string): void {
  newPositionOpen.value = false;
  addTab(newSession(sfen));
  notify("指定した局面から始まる定跡を開きました");
}

/** 「新規」の横の ▾ */
function openNewMenu(e: MouseEvent): void {
  openButtonMenu(e, [{ label: "局面を指定して新規…　(SFEN)", action: () => (newPositionOpen.value = true) }]);
}

/** 棋譜欄の「貼り付け…」の横の ▾: 棋譜を消す (定跡は変えない) */
function openKifuMenu(e: MouseEvent): void {
  const empty = session.value.record.variations.length === 0;
  openButtonMenu(e, [{ label: "棋譜を消す (本譜・変化をすべて)", action: () => void clearKifu(), disabled: empty }]);
}

async function clearKifu(): Promise<void> {
  const s = session.value;
  // 棋譜は元に戻すで戻せないので確かめる
  if (!(await askConfirm("棋譜 (本譜・変化) をすべて消して、開始局面に戻ります。定跡は変わりません。元に戻すでは戻せません。", "消す"))) return;
  if (session.value !== s) return;
  s.clearRecord();
  notify("棋譜を消しました");
}

async function save(saveAs = false): Promise<void> {
  const s = session.value;
  try {
    // 中身を作った時点の状態を覚えておき、書き終わったらその状態だけを保存済みにする
    // (保存先を選ぶ間・書き込みを待つ間に編集しても、その編集は未保存のまま)
    const mark = s.saveMark();
    const ref2 = await saveBookFile(s.toSbkBytes(), s.file ?? { name: s.name }, saveAs);
    if (!ref2) return;
    s.file = ref2;
    s.name = ref2.name;
    s.markSaved(mark);
    notify(`${ref2.name} に保存しました`);
  } catch (e) {
    notify(`保存できませんでした: ${(e as Error).message}`, "error");
  }
}

/** ボタンの下にメニューを出す (右寄せなら、ボタンの右端にメニューの右端をそろえる) */
function openButtonMenu(e: MouseEvent, items: MenuItem[], alignRight = false): void {
  const button = e.currentTarget as HTMLElement;
  // 開いているメニューのボタンをもう一度押したら、閉じるだけ (押した時点でメニューは閉じるので、開き直さない)
  const reopening = pressedOpenMenuOf === button;
  pressedOpenMenuOf = null;
  if (reopening) return;
  const r = button.getBoundingClientRect();
  menuButton = button;
  menu.value = { x: alignRight ? r.right - MENU_WIDTH : r.left, y: r.bottom + 2, items };
}
/** メニューを出したボタン */
let menuButton: HTMLElement | null = null;
/** ポインタを押した時点でメニューが開いていたら、そのメニューを出したボタン (メニューが閉じるより先に見る) */
let pressedOpenMenuOf: HTMLElement | null = null;
function onMenuPress(): void {
  pressedOpenMenuOf = menu.value ? menuButton : null;
}
/** ContextMenu.vue の幅 (min-width) */
const MENU_WIDTH = 260;

/** 「保存」の横の ▾: 別名で保存・書き出し */
function openSaveMenu(e: MouseEvent): void {
  openButtonMenu(e, [
    { label: "別名で保存…　(Shift+Ctrl/⌘+S)", action: () => void save(true) },
    { label: "書き出し…　(やねうら王 .db / .ybb)", action: () => (exporting.value = true) },
    { label: "書き出し…　(強調コメントの局面までの手順 peta_start_sfens.txt)", action: () => void exportLines() },
  ]);
}

/** 強調コメント (**…**) のある局面までの手順を、1 行 1 手順の USI で書き出す (やねうら王の peta_start_sfens.txt の形) */
async function exportLines(): Promise<void> {
  try {
    const r = exportUsiLines(session.value.book, session.value.view);
    if (!r.lines) {
      notify("書き出す手順がありません (局面コメントに **強調** のある局面が対象)");
      return;
    }
    const saved = await saveExportFile(r.bytes, "peta_start_sfens.txt", "txt", workActive() ? work.settings.exportDir : undefined);
    if (saved) notify(`${saved} に書き出しました (手順 ${r.lines})`);
  } catch (e) {
    notify(`書き出せませんでした: ${(e as Error).message}`, "error");
  }
}

/** 元に戻す・やり直すの一覧に出す数 */
const HISTORY_MENU = 20;

/** 「元に戻す」「やり直す」の右クリック: 新しい順の一覧から選んだ操作まで、まとめて戻す / やり直す */
function openHistoryMenu(e: MouseEvent, kind: "undo" | "redo"): void {
  const s = session.value;
  const list = kind === "undo" ? s.history.undoList() : s.history.redoList();
  if (!list.length) return;
  const items: MenuItem[] = [
    { label: kind === "undo" ? "選んだ操作まで元に戻す" : "選んだ操作までやり直す", disabled: true },
    ...list.slice(0, HISTORY_MENU).map((c, i) => ({ label: c.label, action: () => (kind === "undo" ? s.undoSteps(i + 1) : s.redoSteps(i + 1)) })),
  ];
  if (list.length > HISTORY_MENU) items.push({ label: `… ほか ${list.length - HISTORY_MENU} 件`, disabled: true });
  openButtonMenu(e, items);
}

/** 「表示」: めったに変えない見た目の設定 (どれもこの端末に覚える) */
function openViewMenu(e: MouseEvent): void {
  const mark = (on: boolean) => (on ? "● " : "○ ");
  const items: MenuItem[] = [
    { label: `${mark(ui.handPlacement === "topBottom")}駒台を盤の上下に`, action: () => (ui.handPlacement = "topBottom") },
    { label: `${mark(ui.handPlacement === "sides")}駒台を盤の左右に`, action: () => (ui.handPlacement = "sides") },
    { separator: true, label: "" },
    { label: `${mark(ui.treeMap)}ツリーの全体図を出す`, action: () => (ui.treeMap = !ui.treeMap) },
    { separator: true, label: "" },
    { label: "レイアウトリセット", action: resetLayout },
  ];
  openButtonMenu(e, items, true);
}

function closeMenu(): void {
  menu.value = null;
  tree.value?.clearContext();
}

async function copy(kind: CopyKind, moves: readonly string[], from = 0): Promise<void> {
  const text = session.value.copyText(kind, moves, from);
  const ok = await copyToClipboard(text);
  notify(ok ? "コピーしました" : "コピーできませんでした", ok ? "info" : "error");
}

function openMenu(node: number, x: number, y: number): void {
  const s = session.value;
  const view = s.view;
  const moves = nodeMoves(s.book, view, node);
  const items: MenuItem[] = [];
  const kinds: Array<[CopyKind, string]> = [
    ["usi", "USI"],
    ["kif", "KIF"],
    ["ki2", "KI2"],
    ["csa", "CSA"],
    ["ja", "指し手 (記事用)"],
  ];
  for (const [k, l] of kinds) items.push({ label: `ここまでの手順をコピー: ${l}`, action: () => copy(k, moves) });
  // 選択中のノードがこのノードの祖先なら、その間の手順
  let a = node;
  while (a >= 0 && a !== s.cursor.node) a = view.parent[a];
  if (!s.outsideBook && a >= 0 && a !== node) {
    const from = nodeMoves(s.book, view, s.cursor.node).length;
    items.push({ separator: true, label: "" });
    items.push({ label: "選択中の局面からここまでをコピー: USI", action: () => copy("usi", moves, from) });
    items.push({ label: "選択中の局面からここまでをコピー: 指し手 (記事用)", action: () => copy("ja", moves, from) });
  }
  items.push({ separator: true, label: "" });
  if (view.kind[node] === NODE_MERGE) {
    items.push({ label: "合流スタブを選ぶ", action: () => s.selectPinned(node) });
    items.push({ label: "ここを本体にする", action: () => s.makeBody(node) });
  }
  // この局面がほかの開始局面 (この定跡・ほかのタブ) なら、そのツリーへ
  const st = view.state[node];
  if (st >= 0 && s.isOtherRoot(st)) {
    items.push({ label: `この局面を開始局面にしたツリーを見る (${s.rootsList().find((r) => r.state === st)?.name ?? ""})`, action: () => s.setRoot(st) });
  }
  if (st >= 0) {
    const hashes = s.book.hashesOf(st);
    for (const t of tabs.value) {
      if (t !== s && t.isRootPosition(hashes)) items.push({ label: `「${t.name}」の開始局面へ (タブを移る)`, action: () => selectTab(t) });
    }
  }
  // 並べ替え・削除は、右クリックしたノードに対して行う (選択は変えない)
  const isRoot = view.parent[node] < 0;
  const index = view.moveIndex[node];
  const count = isRoot ? 0 : s.book.moveCount(view.state[view.parent[node]]);
  items.push({ label: "第 1 候補にする", action: () => s.reorderNode(node, "first"), disabled: isRoot || index <= 0 });
  items.push({ label: "上の候補へ", action: () => s.reorderNode(node, "up"), disabled: isRoot || index <= 0 });
  items.push({ label: "下の候補へ", action: () => s.reorderNode(node, "down"), disabled: isRoot || index >= count - 1 });
  items.push({ label: "ここまでの手を第 1 候補にする", action: () => s.makeLineFirst(node), disabled: isRoot });
  items.push({ label: "この手を削除", action: () => void s.deleteNode(node, askConfirm), disabled: isRoot });
  const evalCount = s.evalStatesBelow(node).length;
  items.push({
    label: evalCount ? `このノード以下の評価値を消す (${evalCount} 局面)` : "このノード以下の評価値を消す (評価値なし)",
    action: () => s.clearEvalsBelow(node),
    disabled: !evalCount,
  });
  items.push({ separator: true, label: "" });
  if (view.kind[node] === NODE_BODY && s.cursor.treeLinks.firstChild[node] >= 0) {
    items.push({ label: s.collapsed.has(view.state[node]) ? "展開する" : "折りたたむ", action: () => s.toggleCollapse(view.state[node]) });
    items.push({ label: "この下をすべて展開", action: () => s.expandBelow(node) });
  }
  items.push({ label: "すべて展開", action: () => s.expandAll() });
  // 外部ツール (デスクトップ版だけ): このノードまでの手順を渡す
  if (toolsAvailable()) {
    items.push({ separator: true, label: "" });
    const first = firstOnceTool();
    for (const t of toolsUi.list) {
      // 追従のツールは動かし続ける (止めるのは棋譜欄の見出し)。Ctrl/⌘+B は 1 回きりのツールの最初のものだけ
      if (t.kind === "follow") items.push({ label: `追従: ${t.name}`, action: () => runWith(t, moves) });
      else items.push({ label: `外部ツール: ${t.name}${t === first ? "　(Ctrl/⌘+B)" : ""}`, action: () => runWith(t, moves) });
    }
    items.push({ label: "外部ツールの設定…", action: () => (toolsUi.settingsOpen = true) });
  }
  menuButton = null;
  menu.value = { x, y, items };
}

const firstOnceTool = (): ExternalTool | undefined => toolsUi.list.find((t) => t.kind !== "follow");

/** 外部ツールに手順を渡す (moves を省けば、いまの局面までの棋譜)。追従のツールなら、その局面を渡して追従を始める */
function runWith(tool: ExternalTool, moves?: readonly string[]): void {
  const s = session.value;
  try {
    const usi = s.copyText("usi", moves);
    const sfen = s.copyText("sfen", moves).replace(/^sfen /, "");
    if (tool.kind === "follow") void startFollow(tool, usi, sfen);
    else void runExternalTool(tool, usi, sfen);
  } catch (e) {
    notify(`${tool.name}: 手順を作れませんでした: ${(e as Error).message}`, "error");
  }
}

/** Ctrl/⌘+B: 1 回きりの外部ツールの最初のものに、いまの局面までの棋譜を渡す (仮の割り当て。ショートカットの体系と一緒に見直す) */
function runFirstTool(): void {
  const first = firstOnceTool();
  if (first) runWith(first);
  else notify("1 回きりの外部ツールが登録されていません (ツリーの右クリック →「外部ツールの設定…」)");
}

function onKey(e: KeyboardEvent): void {
  const target = e.target as HTMLElement;
  if (target.closest("input, textarea, select") || pasting.value || exporting.value || folderOpen.value || aboutOpen.value || newPositionOpen.value || engineUi.settingsOpen || toolsUi.settingsOpen || menu.value || confirmState.message) return;
  const s = session.value;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key;
  // Shift を押すと e.key は大文字になる (Shift+Ctrl+S など) ので、文字キーは小文字にそろえて比べる
  const lower = key.length === 1 ? key.toLowerCase() : key;
  let handled = true;
  if (mod && lower === "z") {
    if (e.shiftKey) s.redo();
    else s.undo();
  } else if (mod && lower === "y") s.redo();
  else if (mod && lower === "s") void save(e.shiftKey);
  else if (mod && lower === "o") void openFile();
  else if (mod && !e.shiftKey && !e.altKey && lower === "b" && toolsAvailable()) runFirstTool();
  else if (mod && (key === ";" || key === "=" || key === "+")) tree.value?.zoom(1.15);
  else if (mod && key === "-") tree.value?.zoom(1 / 1.15);
  else if (e.altKey && key === "ArrowUp") s.reorderSelected("up");
  else if (e.altKey && key === "ArrowDown") s.reorderSelected("down");
  else if (key === "ArrowLeft") s.left();
  else if (key === "ArrowRight") s.right();
  else if (key === "ArrowUp") s.up();
  else if (key === "ArrowDown") s.down();
  else if (!mod && !e.altKey && lower === "p") s.togglePromotion();
  else if (!mod && !e.altKey && lower === "w") s.toggleWeight01();
  else if (!mod && !e.altKey && lower === "e") s.toggleCollapseSelected();
  else if (!mod && !e.altKey && lower === "q") void expandFromReference(s, 0);
  else if (!mod && !e.altKey && /^[1-9]$/.test(key)) addTopCandidates(s, Number(key));
  else if (!mod && !e.altKey && lower === "x") s.showFlipped();
  else if (!mod && !e.altKey && lower === "b") paneLayout.rightMinimized = !paneLayout.rightMinimized;
  else if (!mod && !e.altKey && key === "Enter" && !target.closest("button, a")) reflectRecord(s);
  else if (!mod && !e.altKey && lower === "c") focusComment();
  else if (!mod && !e.altKey && key === " " && !target.closest("button, a")) tree.value?.revealIfOffscreen();
  else if (key === "Delete" || key === "Backspace") void s.deleteSelected(askConfirm);
  else handled = false;
  if (handled) e.preventDefault();
}

/** Enter: 棋譜のいまの位置までの、定跡に無い手を定跡に足す (棋譜欄の「定跡に反映」と同じ) */
function reflectRecord(s: Session): void {
  if (s.canReflect) s.reflectRecord();
  else notify("棋譜の手はすべて定跡にあります");
}

/** C: 局面コメントの入力欄へ (定跡パネルを最小化していれば戻す) */
function focusComment(): void {
  if (paneLayout.rightMinimized) paneLayout.rightMinimized = false;
  void nextTick(() => document.getElementById("position-comment")?.focus());
}

/** 入力欄・ダイアログ・メニューの中なら、コピー・貼り付けはふつうに任せる */
function clipboardBlocked(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (el?.closest("input, textarea, select, [contenteditable]")) return true;
  return pasting.value || exporting.value || folderOpen.value || aboutOpen.value || newPositionOpen.value || engineUi.settingsOpen || toolsUi.settingsOpen || !!menu.value || !!confirmState.message || !!ui.busy;
}

/** Ctrl/⌘+C: いまの局面までの棋譜を、棋譜欄で最後に使った形式 (既定 USI) でコピー。文字を選んでいればそちら */
function onCopy(e: ClipboardEvent): void {
  if (clipboardBlocked(e.target) || !e.clipboardData) return;
  const selected = window.getSelection();
  if (selected && !selected.isCollapsed && selected.toString().trim()) return;
  const kind = ui.copyKind;
  e.clipboardData.setData("text/plain", session.value.copyText(kind));
  e.preventDefault();
  notify(`${COPY_LABELS[kind]} をコピーしました`);
}

/** Ctrl/⌘+V: すぐ棋譜にする (読めなければ何も出さない)。局面だけ (SFEN) ならツリーのその局面を選ぶ */
function onPaste(e: ClipboardEvent): void {
  if (clipboardBlocked(e.target)) return;
  const text = e.clipboardData?.getData("text/plain") ?? "";
  if (!text.trim()) return;
  e.preventDefault();
  void session.value.loadRecord(text, true, askConfirm, { quiet: true });
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (anyModified()) e.preventDefault();
}

/**
 * ブラウザ・WebView の右クリックメニューを出さない。「再読み込み」を押すと、開いている定跡が全部消える
 * (デスクトップ版は保存していなくても確かめられない)。ツリー・盤・前例の右クリックメニューはそれぞれで出す。
 * 入力欄の中と、文字を選んでいるときだけ、切り取り・コピー・貼り付けのためにそのまま出す。
 */
function onContextMenu(e: MouseEvent): void {
  const el = e.target instanceof Element ? e.target : null;
  if (el?.closest("input, textarea, [contenteditable]")) return;
  const selected = window.getSelection();
  if (selected && !selected.isCollapsed && selected.toString().trim()) return;
  e.preventDefault();
}

/** デスクトップ版: F5・Ctrl/⌘+R の再読み込みも止める (同じく開いている定跡が消え、保存していなくても確かめられない) */
function onReloadKey(e: KeyboardEvent): void {
  if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r")) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/**
 * ステータスバーのキーの案内。いつも出しておくのは、局面を動かす 2 つだけ (ツリーと棋譜)。
 * ほかのキーは、ここに並べると知らせの場所を奪うので出さない (ホバーで出す。いずれヘルプへ移す)
 */
const KEY_HINT = "←→↑↓ ツリー移動 / 棋譜欄クリックで ↑↓ 棋譜移動";
const KEY_HINT_MORE = "ほかのキー: Alt+↑↓ 並べ替え / P 成・不成 / W 重み 0/1 / E 折りたたみ / C コメント / Q 閲覧定跡の最善を足す / Space 選択ノードへ / Delete 削除 / Ctrl+C 棋譜をコピー / Ctrl+V 棋譜・局面を貼り付け" + (toolsAvailable() ? " / Ctrl+B 外部ツール (1 回きりの最初)" : "");

const NARROW = window.matchMedia("(max-width: 900px)");
const onNarrow = () => (narrow.value = NARROW.matches);

onMounted(() => {
  // 動作確認用 (?debug を付けたときだけ): 自動テストからファイルを開けるようにする
  if (new URLSearchParams(location.search).has("debug")) {
    (window as unknown as { kiricanvas: unknown }).kiricanvas = {
      open: (name: string, bytes: number[]) => addTab(Session.fromFile(name, new Uint8Array(bytes))),
      session: () => session.value,
      ui,
      viewport: () => tree.value?.viewport(),
      // 追従 (外部ツール) の知らせを手で入れる (ブラウザ版にはツールが無いので、画面の確かめ用)
      follow: { started: followStarted, message: onFollowMessage },
    };
    // ブラウザ版の ?debug では偽エンジン (検討欄の置き場所などを試す。実際のエンジンにはつながない)
    if (debugFakeEngine() && !isDesktop()) void import("./platform/engineFake").then((m) => setEngineBackend(new m.FakeEngineBackend({ intervalMs: 400 })));
  }
  window.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("copy", onCopy);
  window.addEventListener("paste", onPaste);
  window.addEventListener("contextmenu", onContextMenu);
  window.addEventListener("pointerdown", onMenuPress, true);
  if (isDesktop()) window.addEventListener("keydown", onReloadKey, true);
  void restoreWorkFolder();
  void loadTools();
  onNarrow();
  NARROW.addEventListener("change", onNarrow);
  if (isDesktop()) {
    // デスクトップ版は beforeunload で止められないので、閉じる前に確かめる (src-tauri/src/lib.rs)
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("kiricanvas://close-requested", async () => {
        if (await confirmDiscard()) {
          // エンジンを先に終える (子プロセスを残さない。Rust 側でも終えるが、こちらで待つ方が確実)
          await engineController.quit();
          await stopFollow();
          await invoke("close_app");
        }
      }),
    );
    // 開発ビルドだけ: 自己点検 (KIRICANVAS_SELFTEST=1)
    if (import.meta.env.DEV) void import("./ui/desktopSelfTest").then((m) => m.runDesktopSelfTest());
  }
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("beforeunload", onBeforeUnload);
  window.removeEventListener("copy", onCopy);
  window.removeEventListener("paste", onPaste);
  window.removeEventListener("contextmenu", onContextMenu);
  window.removeEventListener("pointerdown", onMenuPress, true);
  window.removeEventListener("keydown", onReloadKey, true);
  NARROW.removeEventListener("change", onNarrow);
});
</script>

<template>
  <div class="app">
    <header class="toolbar">
      <span class="split">
        <button title="平手の初期局面から始まる、空の定跡" @click="newBook">新規</button>
        <button class="more" title="局面を指定して新規" aria-label="新規のほかの操作" aria-haspopup="menu" @click="openNewMenu">▾</button>
      </span>
      <button title="Ctrl/⌘+O" @click="openFile">開く…</button>
      <template v-if="work.available">
        <button v-if="work.folder.needsPermission" class="folder" title="ブラウザがもう一度許可を聞きます" @click="grantWorkFolder">作業フォルダ「{{ work.folder.current }}」を使う</button>
        <button v-else class="folder" :title="work.folder.current ? '作業フォルダの定跡・設定・まとめて書き出す' : '作業フォルダを選ぶ (使わなければファイル単体で扱える)'" @click="folderOpen = true">
          {{ work.folder.current ? `作業フォルダ: ${work.folder.current}${work.folder.missing ? " (見つからない)" : ""}` : "作業フォルダ…" }}
        </button>
      </template>
      <span class="split">
        <button title="Ctrl/⌘+S" @click="save()">保存</button>
        <button class="more" title="別名で保存・書き出し" aria-label="保存のほかの操作" aria-haspopup="menu" @click="openSaveMenu">▾</button>
      </span>
      <span class="sep" />
      <button :disabled="!status.canUndo" title="Ctrl/⌘+Z (右クリックで、戻す所を一覧から選ぶ)" @click="session.undo()" @contextmenu.prevent="openHistoryMenu($event, 'undo')">元に戻す</button>
      <button :disabled="!status.canRedo" title="Shift+Ctrl/⌘+Z (右クリックで、やり直す所を一覧から選ぶ)" @click="session.redo()" @contextmenu.prevent="openHistoryMenu($event, 'redo')">やり直す</button>
      <span class="sep" />
      <button v-if="engineOk" :class="{ on: engineUi.open }" title="エンジン検討の欄を出す / しまう (しまうとエンジンを終える)。欄は掴んで動かせ、大きさも変えられる (表示のレイアウトリセットで既定に戻る)" @click="toggleEnginePanel">検討</button>
      <span v-if="engineOk" class="sep" />
      <button @click="ui.flipped = !ui.flipped">盤反転</button>
      <label class="check" title="盤で指した手を、定跡のツリーに足す"><input v-model="ui.addToTree" type="checkbox" /> 盤の手をツリーに追加</label>
      <span class="grow" />
      <button title="駒台の位置・全体図・レイアウトリセット" aria-haspopup="menu" @click="openViewMenu">表示 ▾</button>
      <button title="バージョン情報" aria-label="バージョン情報" @click="aboutOpen = true">？</button>
    </header>
    <main ref="main" class="main" :style="gridStyle">
      <div ref="leftPane" class="left">
        <BoardView />
        <KifuPanel @paste="pasting = true" @more="openKifuMenu" />
      </div>
      <Splitter class="sash-left" axis="x" @move="moveLeft" />
      <div class="tab-row">
        <TabBar />
        <!-- ツリーの操作は、ツリーのすぐ上 (タブの行の右端) に置く -->
        <div class="tree-tools">
          <button @click="session.expandAll()">すべて展開</button>
          <button title="ツリーを縮小 (Ctrl/⌘+-)" aria-label="ツリーを縮小" @click="tree?.zoom(1 / 1.15)">－</button>
          <button title="ツリーを拡大 (Ctrl/⌘+;)" aria-label="ツリーを拡大" @click="tree?.zoom(1.15)">＋</button>
        </div>
      </div>
      <div class="tree-pane"><TreeView ref="tree" @context="openMenu" /></div>
      <Splitter
        class="sash-right"
        axis="x"
        :minimized="paneLayout.rightMinimized"
        label="◀ 定跡パネル"
        @start="rememberSizes"
        @move="moveRight"
        @restore="paneLayout.rightMinimized = false"
      />
      <div ref="sidePane" class="side-pane" :class="{ minimized: paneLayout.rightMinimized }"><SidePanel /></div>
      <Splitter
        class="sash-bottom"
        axis="y"
        :minimized="paneLayout.bottomMinimized"
        label="▲ 前例・候補手の表"
        @start="rememberSizes"
        @move="moveBottom"
        @restore="paneLayout.bottomMinimized = false"
      />
      <div class="reference-pane"><ReferencePanel /></div>
      <!-- 検討欄は浮かせて出す (掴んで動かす・右下で大きさを変える。位置はこの端末に覚える) -->
      <FloatingBox v-if="engineUi.open" :default-width="860" :default-height="300"><EnginePanel @close="toggleEnginePanel" /></FloatingBox>
    </main>
    <footer class="status">
      <span class="file" :title="status.name">{{ status.name }}<span v-if="status.modified" class="mod"> ● 未保存</span></span>
      <span class="msg" :class="{ error: ui.messageKind === 'error' }" :title="ui.message" role="status" aria-live="polite">
        {{ ui.message
        }}<button v-if="ui.message && ui.messageAction" class="dismiss" @click="ui.messageAction.run()">{{ ui.messageAction.label }}</button
        ><button v-if="ui.message && ui.messageKind === 'error'" class="dismiss" title="この知らせを消す" aria-label="この知らせを消す" @click="dismissMessage">×</button>
      </span>
      <span class="keys" :title="KEY_HINT_MORE">{{ KEY_HINT }}</span>
    </footer>
    <ContextMenu v-if="menu" v-bind="menu" @close="closeMenu" />
    <PasteDialog v-if="pasting" @close="pasting = false" />
    <ExportDialog v-if="exporting" @close="exporting = false" />
    <NewPositionDialog v-if="newPositionOpen" @close="newPositionOpen = false" @create="newBookFrom" />
    <ExternalToolsDialog v-if="toolsUi.settingsOpen" @close="toolsUi.settingsOpen = false" />
    <AboutDialog v-if="aboutOpen" @close="aboutOpen = false" />
    <WorkFolderDialog v-if="folderOpen" @close="folderOpen = false" @open="openFromFolder" />
    <EngineSettingsDialog v-if="engineUi.settingsOpen" @close="engineUi.settingsOpen = false" />
    <ConfirmDialog />
    <div v-if="ui.busy" class="busy" role="status" aria-live="polite">
      <div class="busy-box"><span class="spinner" />{{ ui.busy }}</div>
    </div>
  </div>
</template>

<style scoped>
.app {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  height: 100%;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}
.sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 4px;
}
.check {
  display: flex;
  align-items: center;
  gap: 4px;
}
.grow {
  flex: 1;
}
/* 「保存」と ▾ を 1 つのボタンのようにつなげる */
.split {
  display: flex;
}
.split button:first-child {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.split .more {
  margin-left: -1px;
  padding: 3px 5px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
.main {
  position: relative;
  display: grid;
  min-height: 0;
  overflow: hidden;
}
.toolbar button.on {
  color: var(--accent);
  border-color: var(--accent);
}
.left {
  grid-column: 1;
  grid-row: 1 / 5;
  display: grid;
  grid-template-rows: auto 1fr;
  min-height: 0;
  min-width: 0;
}
.sash-left {
  grid-column: 2;
  grid-row: 1 / 5;
}
/* タブはツリーの左端から (盤と棋譜はタブの横まで縦いっぱい) */
.tab-row {
  grid-column: 3 / 6;
  grid-row: 1;
  min-width: 0;
  display: flex;
}
.tab-row > :first-child {
  flex: 1;
  min-width: 0;
}
/* ツリーの操作 (タブの行の右端。地と下の線はタブの行と同じ) */
.tree-tools {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 6px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.tree-tools button {
  height: 18px;
  padding: 0 7px;
  font-size: 12px;
  line-height: 16px;
}
.tree-pane {
  grid-column: 3;
  grid-row: 2;
}
.sash-right {
  grid-column: 4;
  grid-row: 2;
}
.side-pane {
  grid-column: 5;
  grid-row: 2;
  overflow: hidden;
}
.side-pane.minimized {
  visibility: hidden;
}
.sash-bottom {
  grid-column: 3 / 6;
  grid-row: 3;
}
.tree-pane,
.side-pane,
.reference-pane {
  min-height: 0;
  min-width: 0;
}
/* 前例・候補手はツリーと定跡パネルの下に通す (盤と棋譜は縦いっぱい) */
.reference-pane {
  grid-column: 3 / 6;
  grid-row: 4;
  overflow: hidden;
}
/* 狭い画面では縦に積む */
@media (max-width: 900px) {
  .main {
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .left {
    flex: none;
    grid-template-rows: auto 260px;
  }
  .splitter {
    display: none;
  }
  .tab-row {
    flex: none;
    order: -1;
  }
  .side-pane.minimized {
    visibility: visible;
  }
  .tree-pane {
    flex: none;
    height: 60vh;
    border-top: 1px solid var(--border);
  }
  .side-pane :deep(.side) {
    height: auto;
    border-left: none;
  }
  /* 縦に積むと高さが足りないので、どれも縮めない (縮むと隣に重なる) */
  .side-pane,
  .reference-pane {
    flex: none;
  }
  .keys {
    display: none;
  }
}
.status {
  display: flex;
  gap: 16px;
  padding: 3px 10px;
  font-size: 12px;
  background: var(--panel);
  border-top: 1px solid var(--border);
  white-space: nowrap;
  overflow: hidden;
}
.mod {
  color: var(--warn);
}
/* 知らせの場所は必ず残す: ファイル名とキーの案内が先に縮んで省略される */
.file {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.msg {
  flex: 1 1 auto;
  min-width: 14em;
  overflow: hidden;
  text-overflow: ellipsis;
}
.msg.error {
  color: var(--warn);
}
.dismiss {
  margin-left: 6px;
  padding: 0 5px;
  font-size: 11px;
  line-height: 1.3;
  vertical-align: 1px;
}
.keys {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-dim);
}
.busy {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 45%);
  z-index: 50;
}
.busy-box {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 20px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 14px;
}
.spinner {
  width: 16px;
  height: 16px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
