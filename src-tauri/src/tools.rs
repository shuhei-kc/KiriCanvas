//! 外部ツール (デスクトップ版だけ): いまの局面の手順を、利用者が選んだプログラムに渡して実行する。
//!
//! - 登録できるのは、ダイアログで選んだ実行ファイルだけ (アプリの設定フォルダの external-tools.json に覚える)。
//!   画面から変えられるのは表示名と並び順と削除だけで、パスは渡せない (エンジンと同じ考え方)
//! - 渡すのは USI の position コマンド (`position startpos moves …`) と、その局面の SFEN。
//!   標準入力に USI を 1 行書き、環境変数 KIRICANVAS_USI / KIRICANVAS_SFEN にも入れる。
//!   コマンドラインには何も足さない (シェルを通さないので、局面の文字が解釈されることはない)
//! - 終わるのを待ち (上限 TIMEOUT)、終了コードと標準出力・標準エラーの最初の数行を返す。
//!   時間切れは、ツールが起動した子プロセスごと止める (Windows は taskkill /T、Mac / Linux はプロセスグループ。エンジンと同じ)
//! - 手順を受け取る。受け取るのは標準出力の `position …` の行だけ:
//!   - 1 回きりのツール: 2 行目以降の最後の `position …` 行を結果に添える (画面が棋譜にする)
//!   - 追従のツール (kind = follow): 動かし続け、`position …` の行が出るたびに画面へ知らせる (続けて出たら最後の行だけ、0.1 秒に 1 回まで)。
//!     動かせるのはアプリに 1 つ。止めるときは標準入力を閉じ、1 秒待って終わらなければ子プロセスごと止める
//!     追従だけは、`csa begin` の行から `csa end` の行までを CSA の棋譜 (局面全体) として受け取る (コメントごと)。
//!     中身はバイト列のまま画面へ渡す (文字コードは画面が行ごとに見る)。CSA_MAX_BYTES を超えたものは捨てる
//! - 作業フォルダは実行ファイルのあるフォルダ。Windows の .bat / .cmd は cmd.exe /c で起動する (エンジンと同じ)

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::blocking;

/// 登録できる数 (技術的な制約ではなく、右クリックメニューが長くなりすぎないための上限)
pub const MAX_TOOLS: usize = 16;
/// 待つ上限
const TIMEOUT: Duration = Duration::from_secs(30);
/// 画面に返す出力の上限 (行)
const MAX_LINES: usize = 20;
/// 読む出力の上限 (バイト。これより先は読み捨てる)
const MAX_BYTES: usize = 64 * 1024;

/// 追従が画面を直す間隔 (続けて届いた行は最後の 1 行だけ知らせる)
const FOLLOW_INTERVAL: Duration = Duration::from_millis(100);
/// 追従で受け取る CSA の上限 (バイト。これを超えた塊は捨てる)
const CSA_MAX_BYTES: usize = 1024 * 1024;
/// CSA の塊の始まりと終わりの行
const CSA_BEGIN: &[u8] = b"csa begin";
const CSA_END: &[u8] = b"csa end";
/// 追従を止めるとき、標準入力を閉じてから待つ時間
const FOLLOW_STOP_WAIT: Duration = Duration::from_secs(1);

/// 種別: 1 回きり (終わるまで待って結果を出す) / 追従 (動かし続けて、出てくる局面に棋譜を合わせる)
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ToolKind {
    #[default]
    Once,
    Follow,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq)]
pub struct Tool {
    pub id: String,
    pub name: String,
    pub path: String,
    /// 前の版の登録には無い (1 回きり)
    #[serde(default)]
    pub kind: ToolKind,
}

/// 画面から受け取る並び (表示名と種別だけ変えられる)
#[derive(serde::Deserialize, Debug, Clone)]
pub struct ToolEdit {
    pub id: String,
    pub name: String,
    /// 無ければ元のまま
    #[serde(default)]
    pub kind: Option<ToolKind>,
}

#[derive(serde::Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    /// 終了コード (時間切れ・強制終了などで無ければ null)
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stdout: Vec<String>,
    pub stderr: Vec<String>,
    /// ツールが返した手順: 標準出力の 2 行目以降の、最後の `position …` 行 (無ければ null)
    pub position: Option<String>,
}

// ---- 覚えている登録 -------------------------------------------------------------

fn tools_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("external-tools.json"))
}

fn load(app: &AppHandle) -> Vec<Tool> {
    tools_file(app).ok().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn store(app: &AppHandle, tools: &[Tool]) -> Result<(), String> {
    let path = tools_file(app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("外部ツールを覚えられませんでした: {e}"))?;
    }
    crate::work::write_atomic(&path, serde_json::to_string_pretty(tools).map_err(|e| e.to_string())?.as_bytes())
}

fn default_name(path: &Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().into_owned()).filter(|s| !s.is_empty()).unwrap_or_else(|| "外部ツール".into())
}

fn new_id(tools: &[Tool]) -> String {
    (1..).map(|n| format!("t{n}")).find(|id| !tools.iter().any(|t| &t.id == id)).unwrap()
}

/// 選んだ実行ファイルを末尾に足す
pub fn add_tool(mut tools: Vec<Tool>, path: &Path) -> Result<Vec<Tool>, String> {
    if tools.len() >= MAX_TOOLS {
        return Err(format!("外部ツールは {MAX_TOOLS} つまでです"));
    }
    let id = new_id(&tools);
    tools.push(Tool { id, name: default_name(path), path: path.to_string_lossy().into_owned(), kind: ToolKind::Once });
    Ok(tools)
}

/// 画面の並び・表示名・種別を当てる。知らない id や重複は断る。載っていないものは消す。パスは元のまま
pub fn apply_edits(tools: &[Tool], edits: &[ToolEdit]) -> Result<Vec<Tool>, String> {
    let mut out = Vec::new();
    for e in edits {
        let Some(t) = tools.iter().find(|t| t.id == e.id) else { return Err("登録に無い外部ツールです".into()) };
        if out.iter().any(|o: &Tool| o.id == e.id) {
            return Err("同じ外部ツールが 2 回あります".into());
        }
        let name = e.name.trim();
        out.push(Tool { name: if name.is_empty() { default_name(Path::new(&t.path)) } else { name.chars().take(60).collect() }, kind: e.kind.unwrap_or(t.kind), ..t.clone() });
    }
    Ok(out)
}

// ---- 実行 ---------------------------------------------------------------------------

/// 受け取る手順の行か (USI の position コマンド)
fn is_position(line: &str) -> bool {
    line.starts_with("position ")
}

/// 読んだ出力: 画面に返す最初の数行と、2 行目以降の最後の `position …` 行
fn read_capped<R: Read>(mut r: R) -> (Vec<String>, Option<String>) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match r.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if buf.len() < MAX_BYTES {
                    let take = n.min(MAX_BYTES - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text.lines().map(str::trim_end).filter(|l| !l.is_empty()).collect();
    let position = lines.iter().skip(1).rev().find(|l| is_position(l)).map(|l| l.to_string());
    (lines.into_iter().take(MAX_LINES).map(str::to_string).collect(), position)
}

/// 実行して終わるのを待つ (テストできるように Tauri に依らない形)
pub fn run_tool(path: &Path, usi: &str, sfen: &str, timeout: Duration) -> Result<RunResult, String> {
    if !path.is_file() {
        return Err(format!("実行ファイルが見つかりません: {}", path.display()));
    }
    let (program, args, cwd) = kiricanvas_usi::process::launch_plan(path, cfg!(windows));
    let mut cmd = Command::new(&program);
    cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.env("KIRICANVAS_USI", usi).env("KIRICANVAS_SFEN", sfen);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        // 自分のプロセスグループにする (pid = pgid)。時間切れのとき、スクリプトが起動した子ごと止めるため
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("起動できませんでした ({}): {e}", path.display()))?;
    if let Some(mut stdin) = child.stdin.take() {
        // 読まずに終わるツールもあるので、書けなくても失敗にしない
        let _ = stdin.write_all(format!("{usi}\n").as_bytes());
    }
    let out = child.stdout.take().map(|s| std::thread::spawn(move || read_capped(s)));
    let err = child.stderr.take().map(|s| std::thread::spawn(move || read_capped(s)));

    let pid = child.id();
    let (tx, rx) = mpsc::channel();
    let waiter = std::thread::spawn(move || {
        let status = child.wait();
        let _ = tx.send(());
        status
    });
    let timed_out = rx.recv_timeout(timeout).is_err();
    if timed_out {
        kill_tree(pid);
    }
    let code = waiter.join().ok().and_then(|s| s.ok()).and_then(|s| s.code());
    let (stdout, position) = out.and_then(|h| h.join().ok()).unwrap_or_default();
    let (stderr, _) = err.and_then(|h| h.join().ok()).unwrap_or_default();
    Ok(RunResult { code: if timed_out { None } else { code }, timed_out, stdout, stderr, position })
}

fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(0x0800_0000).status();
    }
    #[cfg(unix)]
    {
        // プロセスグループごと (sh だけ止めても、その子が出力の口を持ったまま残り、終わるまで待たされる)
        let _ = Command::new("kill").args(["-9", "--", &format!("-{pid}")]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

// ---- 追従 ---------------------------------------------------------------------------

/// 追従のツールからの知らせ
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FollowEvent {
    /// `position …` の行 (局面全体)
    Position(String),
    /// `csa begin` から `csa end` までの行 (CSA の棋譜の全体。文字コードは見ていない)
    Csa(Vec<u8>),
    /// ツールが終わった (止めたときも)。終了コードが無ければ None
    End(Option<i32>),
}

#[derive(Default)]
struct Latest {
    /// 最後に届いた局面 (`position …` の行か、CSA の塊)
    item: Option<FollowEvent>,
    eof: bool,
}

/// 行の終わりの改行・空白を除く
fn trim_line(line: &[u8]) -> &[u8] {
    let end = line.iter().rposition(|b| !b.is_ascii_whitespace()).map_or(0, |i| i + 1);
    &line[..end]
}

/// 追従の標準出力を 1 行ずつ読み、局面になったものを返す (CSA の塊は `csa end` の行で返す)
#[derive(Default)]
struct FollowReader {
    /// 読んでいる途中の CSA の塊 (None = 塊の外)
    csa: Option<Vec<u8>>,
    /// 塊が上限を超えた (終わりまで読み捨てる)
    overflow: bool,
}

impl FollowReader {
    fn feed(&mut self, raw: &[u8]) -> Option<FollowEvent> {
        let line = trim_line(raw);
        if line == CSA_BEGIN {
            // 終わりの無いまま次が始まったら、前の塊は捨てる
            self.csa = Some(Vec::new());
            self.overflow = false;
            return None;
        }
        if let Some(block) = self.csa.as_mut() {
            if line == CSA_END {
                let block = self.csa.take().unwrap_or_default();
                return if self.overflow { None } else { Some(FollowEvent::Csa(block)) };
            }
            if block.len() + line.len() + 1 > CSA_MAX_BYTES {
                self.overflow = true;
                block.clear();
            } else if !self.overflow {
                block.extend_from_slice(line);
                block.push(b'\n');
            }
            return None;
        }
        let text = String::from_utf8_lossy(line);
        is_position(&text).then(|| FollowEvent::Position(text.into_owned()))
    }
}

/// 動いている追従のツール (テストできるように Tauri に依らない形)
pub struct Follow {
    stdin: Option<ChildStdin>,
    pid: u32,
    done: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

/// 起動する。標準入力に始めたときの局面を 1 行渡し (閉じない)、標準出力の `position …` 行と CSA の塊を emit で知らせる。時間切れは無い
pub fn start_follow(path: &Path, usi: &str, sfen: &str, emit: impl Fn(FollowEvent) + Send + 'static) -> Result<Follow, String> {
    if !path.is_file() {
        return Err(format!("実行ファイルが見つかりません: {}", path.display()));
    }
    let (program, args, cwd) = kiricanvas_usi::process::launch_plan(path, cfg!(windows));
    let mut cmd = Command::new(&program);
    // 標準エラーは読まない (捨てる。読まずに溜めるとツールが止まる)
    cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    cmd.env("KIRICANVAS_USI", usi).env("KIRICANVAS_SFEN", sfen);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("起動できませんでした ({}): {e}", path.display()))?;
    let pid = child.id();
    let mut stdin = child.stdin.take();
    if let Some(s) = stdin.as_mut() {
        // 読まないツールもあるので、書けなくても失敗にしない
        let _ = s.write_all(format!("{usi}\n").as_bytes());
        let _ = s.flush();
    }
    let stdout = child.stdout.take().ok_or("標準出力を開けませんでした")?;

    let latest = Arc::new((Mutex::new(Latest::default()), Condvar::new()));
    {
        let latest = latest.clone();
        std::thread::spawn(move || {
            let mut r = BufReader::new(stdout);
            let mut buf = Vec::new();
            let mut reader = FollowReader::default();
            loop {
                buf.clear();
                match r.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        // 局面だけ。続けて届いたら前のものは捨てる (どれも局面全体なので、取りこぼしても壊れない)
                        if let Some(item) = reader.feed(&buf) {
                            latest.0.lock().unwrap().item = Some(item);
                            latest.1.notify_all();
                        }
                    }
                }
            }
            latest.0.lock().unwrap().eof = true;
            latest.1.notify_all();
        });
    }
    let done = Arc::new(AtomicBool::new(false));
    let worker = {
        let done = done.clone();
        std::thread::spawn(move || {
            loop {
                let item = {
                    let mut g = latest.0.lock().unwrap();
                    while g.item.is_none() && !g.eof {
                        g = latest.1.wait(g).unwrap();
                    }
                    g.item.take()
                };
                match item {
                    Some(e) => {
                        emit(e);
                        std::thread::sleep(FOLLOW_INTERVAL);
                    }
                    None => break,
                }
            }
            let code = child.wait().ok().and_then(|s| s.code());
            done.store(true, Ordering::SeqCst);
            emit(FollowEvent::End(code));
        })
    };
    Ok(Follow { stdin, pid, done, worker: Some(worker) })
}

impl Follow {
    /// 止める: 標準入力を閉じ、少し待って終わらなければ子プロセスごと止める。終わるまで待つ
    pub fn stop(mut self) {
        self.finish(FOLLOW_STOP_WAIT);
    }

    fn finish(&mut self, wait: Duration) {
        drop(self.stdin.take());
        let deadline = Instant::now() + wait;
        while !self.done.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        if !self.done.load(Ordering::SeqCst) {
            kill_tree(self.pid);
        }
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}

impl Drop for Follow {
    fn drop(&mut self) {
        // 止め忘れても子プロセスを残さない
        if self.worker.is_some() {
            self.finish(Duration::ZERO);
        }
    }
}

/// 動いている追従 (アプリに 1 つ)
#[derive(Default)]
pub struct FollowSlot {
    current: Mutex<Option<Follow>>,
    /// 起動ごとの番号 (画面が前の追従の知らせを捨てるため)
    runs: AtomicU64,
}

const FOLLOW_EVENT: &str = "kiricanvas://tool-follow";

#[derive(serde::Serialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum FollowPayload {
    Position { run: u64, line: String },
    /// CSA の棋譜のバイト列 (数の並びで渡す。対局 1 つは数十 KB まで)
    Csa { run: u64, bytes: Vec<u8> },
    End { run: u64, code: Option<i32> },
}

/// アプリを終えるとき (lib.rs の RunEvent::Exit)
pub fn shutdown(slot: &FollowSlot) {
    if let Some(f) = slot.current.lock().unwrap().take() {
        f.stop();
    }
}

// ---- コマンド -----------------------------------------------------------------------

#[tauri::command]
pub fn tools_list(app: AppHandle) -> Vec<Tool> {
    load(&app)
}

/// 実行ファイルを選んで末尾に足す。選ばなければ今の一覧のまま
#[tauri::command]
pub async fn tools_add(app: AppHandle) -> Result<Vec<Tool>, String> {
    let tools = load(&app);
    if tools.len() >= MAX_TOOLS {
        return Err(format!("外部ツールは {MAX_TOOLS} つまでです"));
    }
    let a = app.clone();
    let picked = blocking(move || Ok(crate::file_dialog(&a).set_title("外部ツールの実行ファイル").blocking_pick_file().and_then(|p| p.into_path().ok()))).await?;
    let Some(path) = picked else { return Ok(tools) };
    let tools = add_tool(load(&app), &path)?;
    store(&app, &tools)?;
    Ok(tools)
}

/// 並び・表示名・削除を当てる
#[tauri::command]
pub fn tools_update(app: AppHandle, edits: Vec<ToolEdit>) -> Result<Vec<Tool>, String> {
    let tools = apply_edits(&load(&app), &edits)?;
    store(&app, &tools)?;
    Ok(tools)
}

/// 登録した外部ツールを実行する (id で選ぶ。パスは覚えているものを使う)
#[tauri::command]
pub async fn tools_run(app: AppHandle, id: String, usi: String, sfen: String) -> Result<RunResult, String> {
    let tool = checked_tool(&app, &id, &usi, &sfen)?;
    blocking(move || run_tool(Path::new(&tool.path), &usi, &sfen, TIMEOUT)).await
}

fn checked_tool(app: &AppHandle, id: &str, usi: &str, sfen: &str) -> Result<Tool, String> {
    if !is_position(usi) || usi.contains(['\n', '\r', '\0']) || sfen.contains(['\n', '\r', '\0']) {
        return Err("渡す局面の形式が違います".into());
    }
    load(app).into_iter().find(|t| t.id == id).ok_or_else(|| "この外部ツールは登録されていません".to_string())
}

/// 追従を始める (前の追従は止めてから)。起動ごとの番号を返す。局面と終わりは FOLLOW_EVENT で知らせる
#[tauri::command]
pub async fn tools_follow_start(app: AppHandle, slot: State<'_, FollowSlot>, id: String, usi: String, sfen: String) -> Result<u64, String> {
    let tool = checked_tool(&app, &id, &usi, &sfen)?;
    let before = slot.current.lock().unwrap().take();
    let run = slot.runs.fetch_add(1, Ordering::SeqCst) + 1;
    let emitter = app.clone();
    let follow = blocking(move || {
        if let Some(f) = before {
            f.stop();
        }
        start_follow(Path::new(&tool.path), &usi, &sfen, move |event| {
            let payload = match event {
                FollowEvent::Position(line) => FollowPayload::Position { run, line },
                FollowEvent::Csa(bytes) => FollowPayload::Csa { run, bytes },
                FollowEvent::End(code) => FollowPayload::End { run, code },
            };
            let _ = emitter.emit(FOLLOW_EVENT, payload);
        })
    })
    .await?;
    // 待つ間に別の追従が始まっていたら、そちらを止めて入れ替える (動かすのは 1 つ)
    let other = slot.current.lock().unwrap().replace(follow);
    if let Some(f) = other {
        blocking(move || {
            f.stop();
            Ok(())
        })
        .await?;
    }
    Ok(run)
}

/// 追従を止める (動いていなければ何もしない)
#[tauri::command]
pub async fn tools_follow_stop(slot: State<'_, FollowSlot>) -> Result<(), String> {
    let current = slot.current.lock().unwrap().take();
    if let Some(f) = current {
        blocking(move || {
            f.stop();
            Ok(())
        })
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(id: &str, path: &str) -> Tool {
        Tool { id: id.into(), name: id.into(), path: path.into(), kind: ToolKind::Once }
    }

    #[test]
    fn add_names_after_file_and_caps_count() {
        let mut tools = Vec::new();
        for i in 0..MAX_TOOLS {
            tools = add_tool(tools, Path::new(&format!("/x/tool{i}.bat"))).unwrap();
        }
        assert_eq!(tools[0].name, "tool0");
        assert_eq!(tools.iter().map(|t| t.id.clone()).collect::<Vec<_>>(), (1..=MAX_TOOLS).map(|n| format!("t{n}")).collect::<Vec<_>>());
        assert!(add_tool(tools, Path::new("/x/more.bat")).is_err());
    }

    #[test]
    fn edits_reorder_rename_remove_but_never_change_paths() {
        let tools = vec![tool("t1", "/a.bat"), tool("t2", "/b.bat"), tool("t3", "/c.bat")];
        let edit = |id: &str, name: &str, kind: Option<ToolKind>| ToolEdit { id: id.into(), name: name.into(), kind };
        let out = apply_edits(&tools, &[edit("t3", " 六手 ", Some(ToolKind::Follow)), edit("t1", "", None)]).unwrap();
        assert_eq!(
            out,
            vec![
                Tool { id: "t3".into(), name: "六手".into(), path: "/c.bat".into(), kind: ToolKind::Follow },
                Tool { id: "t1".into(), name: "a".into(), path: "/a.bat".into(), kind: ToolKind::Once }
            ]
        );
        assert!(apply_edits(&tools, &[edit("t9", "x", None)]).is_err());
        assert!(apply_edits(&tools, &[edit("t1", "x", None), edit("t1", "y", None)]).is_err());
    }

    /// 標準入力と環境変数で局面が届き、出力と終了コードが返る
    #[test]
    fn run_passes_position_and_returns_output() {
        let dir = tempfile::tempdir().unwrap();
        let (path, body) = if cfg!(windows) {
            (dir.path().join("t.bat"), "@echo off\r\nset /p LINE=\r\necho stdin=%LINE%\r\necho env=%KIRICANVAS_USI%\r\necho sfen=%KIRICANVAS_SFEN%\r\necho warn 1>&2\r\nexit /b 3\r\n")
        } else {
            (dir.path().join("t.sh"), "#!/bin/sh\nread LINE\necho \"stdin=$LINE\"\necho \"env=$KIRICANVAS_USI\"\necho \"sfen=$KIRICANVAS_SFEN\"\necho warn >&2\nexit 3\n")
        };
        std::fs::write(&path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let usi = "position startpos moves 7g7f 3c3d 8h2b+";
        let sfen = "lnsgkgsnl/1r5+B1/pppppp1pp/6p2/9/2P6/PP1PPPPPP/7R1/LNSGKGSNL w B 4";
        let r = run_tool(&path, usi, sfen, Duration::from_secs(20)).unwrap();
        assert_eq!(r.code, Some(3));
        assert!(!r.timed_out);
        assert_eq!(r.stdout, vec![format!("stdin={usi}"), format!("env={usi}"), format!("sfen={sfen}")]);
        assert_eq!(r.stderr, vec!["warn".to_string()]);
        // 1 行目だけが position でも、手順としては受け取らない (1 行目は知らせ欄の文)
        assert_eq!(r.position, None);
    }

    /// テスト用のスクリプトを書く (Unix は sh、Windows は bat)
    fn script(dir: &Path, name: &str, sh: &str, bat: &str) -> PathBuf {
        let (path, body) = if cfg!(windows) { (dir.join(format!("{name}.bat")), bat.to_string()) } else { (dir.join(format!("{name}.sh")), sh.to_string()) };
        std::fs::write(&path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }

    #[test]
    fn old_registrations_without_kind_are_one_shot() {
        let tools: Vec<Tool> = serde_json::from_str(r#"[{"id":"t1","name":"a","path":"/a.bat"}]"#).unwrap();
        assert_eq!(tools[0].kind, ToolKind::Once);
        assert_eq!(serde_json::to_value(ToolKind::Follow).unwrap(), "follow");
    }

    /// 2 行目以降の最後の position 行が、返ってきた手順になる
    #[test]
    fn run_returns_the_last_position_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(
            dir.path(),
            "back",
            "#!/bin/sh\necho 見つけました\necho 'position startpos moves 7g7f'\necho 途中\necho 'position startpos moves 7g7f 3c3d'\necho おわり\n",
            "@echo off\r\necho found\r\necho position startpos moves 7g7f\r\necho mid\r\necho position startpos moves 7g7f 3c3d\r\necho end\r\n",
        );
        let r = run_tool(&path, "position startpos", "s", Duration::from_secs(20)).unwrap();
        assert_eq!(r.code, Some(0));
        assert_eq!(r.stdout.len(), 5);
        assert_eq!(r.position.as_deref(), Some("position startpos moves 7g7f 3c3d"));
    }

    fn collect() -> (mpsc::Receiver<FollowEvent>, impl Fn(FollowEvent) + Send + 'static) {
        let (tx, rx) = mpsc::channel();
        (rx, move |e| {
            let _ = tx.send(e);
        })
    }

    /// 追従: 始めた局面が標準入力に届き、出てきた position 行だけが順に知らされ、ツールが終わると End
    #[test]
    fn follow_reports_positions_then_end() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(
            dir.path(),
            "follow",
            "#!/bin/sh\nread LINE\necho \"$LINE\"\necho ほかの行\nsleep 0.4\necho 'position startpos moves 7g7f'\nsleep 0.4\necho 'position startpos moves 7g7f 3c3d'\nexit 4\n",
            "@echo off\r\nset /p LINE=\r\necho %LINE%\r\necho other\r\nping -n 2 127.0.0.1 >nul\r\necho position startpos moves 7g7f\r\nping -n 2 127.0.0.1 >nul\r\necho position startpos moves 7g7f 3c3d\r\nexit /b 4\r\n",
        );
        let (rx, emit) = collect();
        let f = start_follow(&path, "position startpos moves 2g2f", "s", emit).unwrap();
        let mut got = Vec::new();
        loop {
            let e = rx.recv_timeout(Duration::from_secs(20)).expect("追従の知らせが来ない");
            let end = matches!(e, FollowEvent::End(_));
            got.push(e);
            if end {
                break;
            }
        }
        assert_eq!(
            got,
            vec![
                FollowEvent::Position("position startpos moves 2g2f".into()),
                FollowEvent::Position("position startpos moves 7g7f".into()),
                FollowEvent::Position("position startpos moves 7g7f 3c3d".into()),
                FollowEvent::End(Some(4)),
            ]
        );
        f.stop();
    }

    /// 追従: 続けて届いた行は最後の 1 行だけ知らせる
    #[test]
    fn follow_keeps_only_the_latest_of_a_burst() {
        let dir = tempfile::tempdir().unwrap();
        let mut sh = String::from("#!/bin/sh\necho 'position startpos'\nsleep 0.5\n");
        let mut bat = String::from("@echo off\r\necho position startpos\r\nping -n 2 127.0.0.1 >nul\r\n");
        for i in 1..=30 {
            sh.push_str(&format!("echo 'position startpos moves m{i}'\n"));
            bat.push_str(&format!("echo position startpos moves m{i}\r\n"));
        }
        let path = script(dir.path(), "burst", &sh, &bat);
        let (rx, emit) = collect();
        let f = start_follow(&path, "position startpos", "s", emit).unwrap();
        let mut got = Vec::new();
        loop {
            match rx.recv_timeout(Duration::from_secs(20)).expect("追従の知らせが来ない") {
                FollowEvent::Position(l) => got.push(l),
                FollowEvent::Csa(_) => panic!("CSA は出していない"),
                FollowEvent::End(_) => break,
            }
        }
        f.stop();
        assert_eq!(got.first().map(String::as_str), Some("position startpos"));
        assert_eq!(got.last().map(String::as_str), Some("position startpos moves m30"));
        assert!(got.len() < 15, "間引かれていない: {} 行", got.len());
    }

    /// 追従: `csa begin` から `csa end` までが CSA の塊になる (行の終わりの空白は除き、バイトはそのまま)
    #[test]
    fn follow_reader_collects_a_csa_block() {
        let mut r = FollowReader::default();
        assert_eq!(r.feed(b"hello\r\n"), None);
        assert_eq!(r.feed(b"position startpos\r\n"), Some(FollowEvent::Position("position startpos".into())));
        assert_eq!(r.feed(b"csa begin\r\n"), None);
        assert_eq!(r.feed(b"V2.2\r\n"), None);
        // 塊の中の position 行は CSA の一部 (局面にはしない)
        assert_eq!(r.feed(b"position startpos\n"), None);
        assert_eq!(r.feed(b"'\xa4\xa2 \n"), None);
        assert_eq!(r.feed(b"csa end\n"), Some(FollowEvent::Csa(b"V2.2\nposition startpos\n'\xa4\xa2\n".to_vec())));
        // 塊の外に戻る
        assert_eq!(r.feed(b"csa end\n"), None);
        assert_eq!(r.feed(b"position startpos moves 7g7f\n"), Some(FollowEvent::Position("position startpos moves 7g7f".into())));
    }

    /// 追従: 終わりの無い塊は次の `csa begin` で捨て、上限を超えた塊は丸ごと捨てる
    #[test]
    fn follow_reader_drops_broken_blocks() {
        let mut r = FollowReader::default();
        r.feed(b"csa begin\n");
        r.feed(b"old\n");
        r.feed(b"csa begin\n");
        r.feed(b"new\n");
        assert_eq!(r.feed(b"csa end\n"), Some(FollowEvent::Csa(b"new\n".to_vec())));

        r.feed(b"csa begin\n");
        let big = vec![b'x'; CSA_MAX_BYTES / 2];
        r.feed(&big);
        r.feed(&big);
        r.feed(b"tail\n");
        assert_eq!(r.feed(b"csa end\n"), None);
        // 次の塊は受け取れる
        r.feed(b"csa begin\n");
        r.feed(b"ok\n");
        assert_eq!(r.feed(b"csa end\n"), Some(FollowEvent::Csa(b"ok\n".to_vec())));
    }

    /// 画面へ渡す形 (src/platform/tools.ts の FollowMessage と同じ)。CSA は数の並び
    #[test]
    fn follow_payload_shape() {
        assert_eq!(
            serde_json::to_value(FollowPayload::Csa { run: 3, bytes: vec![86, 0xa4, 10] }).unwrap(),
            serde_json::json!({ "kind": "csa", "run": 3, "bytes": [86, 164, 10] })
        );
        assert_eq!(
            serde_json::to_value(FollowPayload::Position { run: 3, line: "position startpos".into() }).unwrap(),
            serde_json::json!({ "kind": "position", "run": 3, "line": "position startpos" })
        );
    }

    /// 追従: プロセスが出した CSA の塊が届く
    #[test]
    fn follow_reports_a_csa_block() {
        let dir = tempfile::tempdir().unwrap();
        let path = script(
            dir.path(),
            "csa",
            "#!/bin/sh\necho 'csa begin'\necho V2.2\necho PI\necho +\necho +7776FU\necho 'csa end'\n",
            "@echo off\r\necho csa begin\r\necho V2.2\r\necho PI\r\necho +\r\necho +7776FU\r\necho csa end\r\n",
        );
        let (rx, emit) = collect();
        let f = start_follow(&path, "position startpos", "s", emit).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(20)).unwrap(), FollowEvent::Csa(b"V2.2\nPI\n+\n+7776FU\n".to_vec()));
        assert!(matches!(rx.recv_timeout(Duration::from_secs(20)).unwrap(), FollowEvent::End(_)));
        f.stop();
    }

    /// 追従: 止めると標準入力が閉じ、それで終わるツールは自分で終わる。終わらないツールは子プロセスごと止める
    #[test]
    fn follow_stop_closes_stdin_then_kills() {
        let dir = tempfile::tempdir().unwrap();
        // 標準入力が閉じるまで読み続ける (閉じたら 7 で終わる)
        let polite = script(dir.path(), "polite", "#!/bin/sh\necho 'position startpos'\nwhile read L; do :; done\nexit 7\n", "@echo off\r\necho position startpos\r\nmore >nul\r\nexit /b 7\r\n");
        let (rx, emit) = collect();
        let f = start_follow(&polite, "position startpos", "s", emit).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(20)).unwrap(), FollowEvent::Position("position startpos".into()));
        f.stop();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), FollowEvent::End(Some(7)));

        let stuck = script(dir.path(), "stuck", "#!/bin/sh\necho 'position startpos'\nsleep 60\n", "@echo off\r\necho position startpos\r\nping -n 60 127.0.0.1 >nul\r\n");
        let (rx, emit) = collect();
        let f = start_follow(&stuck, "position startpos", "s", emit).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(20)).unwrap(), FollowEvent::Position("position startpos".into()));
        let t0 = Instant::now();
        f.stop();
        assert!(t0.elapsed() < Duration::from_secs(10));
        assert!(matches!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), FollowEvent::End(_)));
    }

    #[test]
    fn run_stops_at_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let (path, body) = if cfg!(windows) {
            (dir.path().join("slow.bat"), "@echo off\r\necho started\r\nping -n 30 127.0.0.1 >nul\r\n")
        } else {
            (dir.path().join("slow.sh"), "#!/bin/sh\necho started\nsleep 30\n")
        };
        std::fs::write(&path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let t0 = std::time::Instant::now();
        let r = run_tool(&path, "position startpos", "s", Duration::from_secs(2)).unwrap();
        assert!(r.timed_out);
        assert_eq!(r.code, None);
        assert!(t0.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn missing_file_is_an_error() {
        assert!(run_tool(Path::new("/no/such/tool.bat"), "position startpos", "s", Duration::from_secs(1)).is_err());
    }
}
