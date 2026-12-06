//! KiriCanvas のデスクトップ版 (Tauri 2)。画面はブラウザ版と同じ (../src)。
//! ここにあるのは、ブラウザではできないことだけ:
//!
//! - 定跡ファイルをパスで開く・上書き保存する (読めるのはダイアログで選んだファイルだけ。
//!   閲覧定跡は読むだけで、書き込めるのは定跡として開いた・保存先に選んだファイルだけ)
//! - 作業フォルダ (work.rs): ダイアログで選んだフォルダの中だけ、定跡の一覧・読み書き・設定・書き出しができる
//! - KiriCompass (KC2) の前例 DB を読み取り専用で引く (kc2.rs)
//! - エンジン検討 (engine.rs): ダイアログで選んだ USI エンジンを起動し、結果を間引いて画面へ送る。USI の層は usi/ (別クレート)
//! - 外部ツール (tools.rs): ダイアログで選んだプログラムに、いまの局面の手順 (USI) を渡して実行する。返ってきた手順 (position の行) を受け取る
//! - 対局ページを既定のブラウザで開く

pub mod engine;
pub mod kc2;
pub mod tools;
pub mod work;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::ipc::{InvokeBody, Request, Response};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
struct AppState {
    /// 読んでよいファイル (ダイアログで選んだもの)
    readable: Mutex<HashSet<PathBuf>>,
    /// 書き込んでよいファイル (定跡として開いたもの・保存先に選んだもの。閲覧定跡は入らない)
    writable: Mutex<HashSet<PathBuf>>,
    /// 開いている前例 DB (パスごとに 1 本の接続を使い回す。KC2 PrecedentReader と同じく、
    /// 開いたままにするとページキャッシュが効き、外付けディスクでも初回以外は速い)
    dbs: Mutex<HashMap<PathBuf, Arc<Mutex<kc2::Db>>>>,
    /// いまの作業フォルダ (ダイアログで選んだもの。中のファイルだけ扱える)
    work: Mutex<Option<PathBuf>>,
    /// 前例一覧の要求の番号。絞り込みの走査は、新しい要求が来たら取り消す (画面はもう古い局面の一覧を待っていない)
    precedent_request: Arc<AtomicU64>,
}

impl AppState {
    fn allow_read(&self, path: &Path) {
        self.readable.lock().unwrap().insert(path.to_path_buf());
    }

    fn allow_write(&self, path: &Path) {
        self.allow_read(path);
        self.writable.lock().unwrap().insert(path.to_path_buf());
    }

    fn check_readable(&self, path: &Path) -> Result<(), String> {
        if self.readable.lock().unwrap().contains(path) {
            Ok(())
        } else {
            Err("このファイルは選ばれていません".into())
        }
    }

    fn work_root(&self) -> Option<PathBuf> {
        self.work.lock().unwrap().clone()
    }

    fn check_writable(&self, path: &Path) -> Result<(), String> {
        if self.writable.lock().unwrap().contains(path) {
            Ok(())
        } else {
            Err("このファイルには保存できません".into())
        }
    }
}

/// 重い処理は画面のスレッドの外で
pub(crate) async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// ファイル・フォルダを選ぶダイアログ。主窓を親にする (親が無いと、主窓の後ろに開いて見えないことがある)
pub(crate) fn file_dialog(app: &AppHandle) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let d = app.dialog().file();
    match app.get_webview_window("main") {
        Some(w) => d.set_parent(&w),
        None => d,
    }
}

// ---- 定跡ファイル ----------------------------------------------------------------

#[tauri::command]
async fn pick_open_book(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let start = state.work_root();
    let picked = blocking(move || {
        let mut d = file_dialog(&app).add_filter("定跡 (.sbk / 連続対局の .sfen / .zip)", &["sbk", "sfen", "zip"]);
        // 作業フォルダがあれば、そこから選び始める
        if let Some(dir) = start {
            d = d.set_directory(dir);
        }
        Ok(d.blocking_pick_file().and_then(|p| p.into_path().ok()))
    })
    .await?;
    if let Some(p) = &picked {
        // 上書きしてよいのは .sbk だけ (.sfen・.zip は新しい定跡として開き、保存先は保存するときに聞く)
        if is_sbk(p) {
            state.allow_write(p);
        } else {
            state.allow_read(p);
        }
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

fn is_sbk(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("sbk"))
}

#[tauri::command]
async fn pick_save_book(app: AppHandle, state: State<'_, AppState>, suggested: String) -> Result<Option<String>, String> {
    let start = state.work_root();
    let picked = blocking(move || {
        let mut d = file_dialog(&app).add_filter("定跡 (.sbk)", &["sbk"]).set_file_name(suggested);
        if let Some(dir) = start {
            d = d.set_directory(dir);
        }
        Ok(d.blocking_save_file().and_then(|p| p.into_path().ok()))
    })
    .await?;
    if let Some(p) = &picked {
        state.allow_write(p);
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

/// 書き出しの保存先を選ぶ。ext は "db" か "ybb" (やねうら王の定跡)、"txt" (手順の一覧。.sfen の名前でも書ける)。
/// dir は作業フォルダの中の書き出し先 (あればそこから選び始める。無ければ作業フォルダ)
#[tauri::command]
async fn pick_save_export(app: AppHandle, state: State<'_, AppState>, suggested: String, ext: String, dir: Option<String>) -> Result<Option<String>, String> {
    let (label, exts): (&str, &[&str]) = match ext.as_str() {
        "db" => ("やねうら王の定跡 (.db)", &["db"]),
        "ybb" => ("やねうら王の定跡 (.ybb)", &["ybb"]),
        "txt" => ("手順の一覧 (.txt / .sfen)", &["txt", "sfen"]),
        _ => return Err("書き出せない形式です".into()),
    };
    let start = state.work_root().map(|root| match dir.as_deref().map(|d| work::resolve_in(&root, d)) {
        Some(Ok(p)) if p.is_dir() => p,
        _ => root,
    });
    let picked = blocking(move || {
        let mut d = file_dialog(&app).add_filter(label, exts).set_file_name(suggested);
        if let Some(dir) = start {
            d = d.set_directory(dir);
        }
        Ok(d.blocking_save_file().and_then(|p| p.into_path().ok()))
    })
    .await?;
    if let Some(p) = &picked {
        state.allow_write(p);
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

/// 閲覧定跡を選ぶ。読むのは range だけなので、数 GB でも全部は読まない
#[tauri::command]
async fn pick_reference_file(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let picked = blocking(move || {
        Ok(file_dialog(&app)
            .add_filter("閲覧定跡 (.ybb / .db / .sbk)", &["ybb", "db", "sbk"])
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok()))
    })
    .await?;
    if let Some(p) = &picked {
        state.allow_read(p);
    }
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[derive(serde::Serialize, Debug, PartialEq)]
struct FileStat {
    size: u64,
    /// 更新時刻 (UNIX 時間のミリ秒)
    modified: f64,
}

fn stat_of(path: &Path) -> Result<FileStat, String> {
    let m = std::fs::metadata(path).map_err(|e| format!("読めませんでした: {e}"))?;
    let modified = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
    Ok(FileStat { size: m.len(), modified })
}

/// offset から length バイト。読むたびに開くので、ファイルが置き換えられても、いまの中身が読める
fn range_of(path: &Path, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let fail = |e: std::io::Error| format!("読めませんでした: {e}");
    let mut f = std::fs::File::open(path).map_err(fail)?;
    f.seek(SeekFrom::Start(offset)).map_err(fail)?;
    let mut out = Vec::with_capacity(length);
    f.take(length as u64).read_to_end(&mut out).map_err(fail)?;
    Ok(out)
}

#[tauri::command]
async fn file_stat(state: State<'_, AppState>, path: String) -> Result<FileStat, String> {
    let path = PathBuf::from(path);
    state.check_readable(&path)?;
    blocking(move || stat_of(&path)).await
}

#[tauri::command]
async fn read_range(state: State<'_, AppState>, path: String, offset: u64, length: usize) -> Result<Response, String> {
    let path = PathBuf::from(path);
    state.check_readable(&path)?;
    Ok(Response::new(blocking(move || range_of(&path, offset, length)).await?))
}

#[tauri::command]
async fn read_file(state: State<'_, AppState>, path: String) -> Result<Response, String> {
    let path = PathBuf::from(path);
    state.check_readable(&path)?;
    let bytes = blocking(move || std::fs::read(&path).map_err(|e| format!("読めませんでした: {e}"))).await?;
    Ok(Response::new(bytes))
}

/// 本文は生のバイト列、パスは "path" ヘッダー (URL エンコード) で受け取る。
/// 一時ファイルに書いてから置き換える (途中で失敗しても元のファイルを壊さない)。
#[tauri::command]
async fn write_file(state: State<'_, AppState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("保存する中身がありません".into());
    };
    let header = request.headers().get("path").and_then(|v| v.to_str().ok()).ok_or("保存先がありません")?;
    let path = PathBuf::from(percent_decode(header)?);
    state.check_writable(&path)?;
    let data = data.clone();
    blocking(move || work::write_atomic(&path, &data)).await
}

fn percent_decode(s: &str) -> Result<String, String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).map_err(|e| e.to_string())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|e| e.to_string())?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

// ---- 作業フォルダ ----------------------------------------------------------------
// 選んだフォルダはアプリの設定フォルダの work-folders.json に覚える (前に選んだものへ切り替えられる)。
// 画面から渡せるのは作業フォルダの中の相対パスだけ。

fn folders_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("work-folders.json"))
}

/// 覚えている作業フォルダを読み、いまの作業フォルダを決める
fn apply_folders(state: &AppState, f: &work::Folders) -> work::FoldersView {
    let view = work::view_of(f);
    *state.work.lock().unwrap() = if view.missing { None } else { f.current.as_ref().map(PathBuf::from) };
    view
}

fn store_folders(app: &AppHandle, f: &work::Folders) -> Result<(), String> {
    let path = folders_file(app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("作業フォルダを覚えられませんでした: {e}"))?;
    }
    work::write_atomic(&path, serde_json::to_string_pretty(f).map_err(|e| e.to_string())?.as_bytes())
}

fn load_folders(app: &AppHandle) -> work::Folders {
    folders_file(app).ok().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

#[tauri::command]
async fn work_folders(app: AppHandle, state: State<'_, AppState>) -> Result<work::FoldersView, String> {
    let f = blocking(move || Ok(load_folders(&app))).await?;
    Ok(apply_folders(&state, &f))
}

#[tauri::command]
async fn work_folder_pick(app: AppHandle, state: State<'_, AppState>) -> Result<Option<work::FoldersView>, String> {
    let a = app.clone();
    let picked = blocking(move || Ok(file_dialog(&a).blocking_pick_folder().and_then(|p| p.into_path().ok()))).await?;
    let Some(dir) = picked else { return Ok(None) };
    let mut f = load_folders(&app);
    work::remember(&mut f, &dir.to_string_lossy());
    store_folders(&app, &f)?;
    Ok(Some(apply_folders(&state, &f)))
}

/// 前に選んだ作業フォルダへ切り替える (覚えているものだけ)
#[tauri::command]
async fn work_folder_use(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<work::FoldersView, String> {
    let mut f = load_folders(&app);
    if !f.recent.contains(&path) {
        return Err("前に選んだフォルダではありません".into());
    }
    if !Path::new(&path).is_dir() {
        return Err("フォルダが見つかりません".into());
    }
    work::remember(&mut f, &path);
    store_folders(&app, &f)?;
    Ok(apply_folders(&state, &f))
}

/// 作業フォルダを外す (ファイル単体の使い方に戻る)。前に選んだものとしては覚えておく
#[tauri::command]
async fn work_folder_forget(app: AppHandle, state: State<'_, AppState>) -> Result<work::FoldersView, String> {
    let mut f = load_folders(&app);
    f.current = None;
    store_folders(&app, &f)?;
    Ok(apply_folders(&state, &f))
}

fn work_root(state: &AppState) -> Result<PathBuf, String> {
    state.work_root().ok_or_else(|| "作業フォルダがありません".into())
}

#[tauri::command]
async fn work_list(state: State<'_, AppState>) -> Result<Vec<work::BookEntry>, String> {
    let root = work_root(&state)?;
    blocking(move || work::list_books(&root)).await
}

/// 作業フォルダの中の定跡を開く。上書き保存できるよう、そのファイルの読み書きを許してパスを返す
#[tauri::command]
fn work_open_book(state: State<'_, AppState>, rel: String) -> Result<String, String> {
    let path = work::resolve_in(&work_root(&state)?, &rel)?;
    if !is_sbk(&path) || !path.is_file() {
        return Err("定跡 (.sbk) ではありません".into());
    }
    state.allow_write(&path);
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn work_settings_read(state: State<'_, AppState>) -> Result<Option<String>, String> {
    let path = work::settings_path(&work_root(&state)?);
    blocking(move || match std::fs::read_to_string(&path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("設定を読めませんでした: {e}")),
    })
    .await
}

#[tauri::command]
async fn work_settings_write(state: State<'_, AppState>, text: String) -> Result<(), String> {
    let path = work::settings_path(&work_root(&state)?);
    blocking(move || {
        std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| format!("設定を書けませんでした: {e}"))?;
        work::write_atomic(&path, text.as_bytes())
    })
    .await
}

/// 書き出し先のフォルダにあるファイルの名前 (無ければ空)
#[tauri::command]
async fn work_export_names(state: State<'_, AppState>, dir: String) -> Result<Vec<String>, String> {
    let path = work::resolve_in(&work_root(&state)?, &dir)?;
    blocking(move || work::file_names(&path)).await
}

/// 書き出したもの (.db / .ybb) を作業フォルダの書き出し先に書く。本文は生のバイト列、
/// 書き出し先と名前は "dir" / "name" ヘッダー (URL エンコード)
#[tauri::command]
async fn work_write_export(state: State<'_, AppState>, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("書き出す中身がありません".into());
    };
    let header = |k: &str| -> Result<String, String> { percent_decode(request.headers().get(k).and_then(|v| v.to_str().ok()).ok_or("書き出し先がありません")?) };
    let dir = work::resolve_in(&work_root(&state)?, &header("dir")?)?;
    let name = header("name")?;
    let path = work::export_target(&dir, &name)?;
    let data = data.clone();
    blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| format!("書き出し先を作れませんでした: {e}"))?;
        work::write_atomic(&path, &data)?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

// ---- 前例 DB (KC2) ----------------------------------------------------------------

/// KC2 の data フォルダの中の DB。名前は KC2 の役割別 DB と同じ (Public / Private / .sfen)。
const SLOTS: [(&str, &str); 3] = [("public", "csa.db"), ("private", "private.db"), ("sfen", "sfen.db")];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Slot {
    slot: &'static str,
    file: &'static str,
    path: String,
    exists: bool,
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    blocking(move || Ok(file_dialog(&app).blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()))).await
}

/// 起動時の data フォルダ (環境変数 KIRICANVAS_KC2_FOLDER。開発・確認用。画面で選んだものが優先)
#[tauri::command]
fn kc_default_folder() -> Option<String> {
    std::env::var("KIRICANVAS_KC2_FOLDER").ok().filter(|s| !s.is_empty())
}

#[tauri::command]
async fn kc_slots(folder: String) -> Result<Vec<Slot>, String> {
    // 共有ボリュームのこともあるので、画面のスレッドでディスクを触らない
    blocking(move || {
        Ok(SLOTS
            .iter()
            .map(|(slot, file)| {
                let path = Path::new(&folder).join(file);
                Slot { slot, file, exists: path.is_file(), path: path.to_string_lossy().into_owned() }
            })
            .collect())
    })
    .await
}

fn db(state: &AppState, path: &str) -> Result<Arc<Mutex<kc2::Db>>, String> {
    let path = PathBuf::from(path);
    if let Some(d) = state.dbs.lock().unwrap().get(&path) {
        return Ok(d.clone());
    }
    // 開くのは前例 DB のスロットの名前のファイルだけ
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !SLOTS.iter().any(|(_, f)| *f == name) {
        return Err("前例 DB の名前ではありません".into());
    }
    let d = Arc::new(Mutex::new(kc2::Db::open(&path)?));
    state.dbs.lock().unwrap().insert(path, d.clone());
    Ok(d)
}

#[tauri::command]
async fn kc_candidates(state: State<'_, AppState>, path: String, sfen: String) -> Result<Vec<kc2::Candidate>, String> {
    let d = db(&state, &path)?;
    blocking(move || d.lock().unwrap().candidates(&sfen)).await
}

#[tauri::command]
async fn kc_precedents(
    state: State<'_, AppState>,
    path: String,
    sfen: String,
    newest: bool,
    after: Option<(i64, i64, i64)>,
    limit: i64,
    q: Option<String>,
) -> Result<kc2::PrecedentPage, String> {
    let d = db(&state, &path)?;
    let names = q.as_deref().and_then(kc2::NameQuery::parse);
    let counter = state.precedent_request.clone();
    let mine = counter.fetch_add(1, Ordering::SeqCst) + 1;
    blocking(move || {
        let stop = || counter.load(Ordering::SeqCst) != mine;
        if stop() {
            return Err("前例の取得を取り消しました".into());
        }
        d.lock().unwrap().precedents(&sfen, newest, after, limit.clamp(1, 1000), names.as_ref(), kc2::FILTER_BUDGET, &stop)
    })
    .await
}

#[tauri::command]
async fn kc_game(state: State<'_, AppState>, path: String, game_id: i64) -> Result<kc2::Game, String> {
    let d = db(&state, &path)?;
    blocking(move || d.lock().unwrap().game(game_id)?.ok_or_else(|| "指定された棋譜が DB にありません".to_string())).await
}

// ---- そのほか ----------------------------------------------------------------------

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("開けるのは http(s) の URL だけです".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// 開発ビルドの自己点検 (src/ui/desktopSelfTest.ts) を動かすか (KIRICANVAS_SELFTEST=1)
#[tauri::command]
fn selftest_enabled() -> bool {
    cfg!(debug_assertions) && std::env::var("KIRICANVAS_SELFTEST").as_deref() == Ok("1")
}

/// 自己点検で書き換える一時ファイルのパス (開発ビルドだけ。読み書きを許す)
#[tauri::command]
fn selftest_temp_path(state: State<'_, AppState>) -> Result<String, String> {
    if !cfg!(debug_assertions) {
        return Err("開発ビルドだけ".into());
    }
    let path = std::env::temp_dir().join("kiricanvas-selftest.ybb");
    state.allow_write(&path);
    Ok(path.to_string_lossy().into_owned())
}

/// 自己点検の結果を端末に書く (開発ビルドだけ)
#[tauri::command]
fn debug_log(msg: String) {
    if cfg!(debug_assertions) {
        eprintln!("[kiricanvas] {msg}");
    }
}

/// 窓を閉じてよいと画面が答えたら立てる (未保存の確認を済ませた)
static CLOSE_OK: AtomicBool = AtomicBool::new(false);

/// 画面が確認を済ませたので閉じる
#[tauri::command]
fn close_app(app: AppHandle) {
    CLOSE_OK.store(true, Ordering::SeqCst);
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .manage(engine::EngineSlot::default())
        .manage(tools::FollowSlot::default())
        // 窓を閉じる前に、未保存の変更があれば画面に確かめてもらう (ブラウザ版の beforeunload の代わり)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !CLOSE_OK.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("kiricanvas://close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            pick_open_book,
            pick_save_book,
            pick_save_export,
            pick_reference_file,
            file_stat,
            read_range,
            read_file,
            write_file,
            pick_folder,
            work_folders,
            work_folder_pick,
            work_folder_use,
            work_folder_forget,
            work_list,
            work_open_book,
            work_settings_read,
            work_settings_write,
            work_export_names,
            work_write_export,
            kc_default_folder,
            kc_slots,
            kc_candidates,
            kc_precedents,
            kc_game,
            open_url,
            close_app,
            selftest_enabled,
            selftest_temp_path,
            debug_log,
            engine::engine_pick,
            engine::engine_known,
            engine::engine_probe,
            engine::engine_cpu_count,
            engine::engine_start,
            engine::engine_analyze,
            engine::engine_stop,
            engine::engine_set_options,
            engine::engine_quit,
            engine::engine_quit_all,
            engine::engine_log,
            tools::tools_list,
            tools::tools_add,
            tools::tools_update,
            tools::tools_run,
            tools::tools_follow_start,
            tools::tools_follow_stop
        ])
        .build(tauri::generate_context!())
        .expect("KiriCanvas を起動できませんでした")
        .run(|app, event| {
            // 終えるときは、動いているエンジンと追従のツールを必ず止める (子プロセスを残さない)
            if let tauri::RunEvent::Exit = event {
                tools::shutdown(&app.state::<tools::FollowSlot>());
                engine::shutdown(&app.state::<engine::EngineSlot>());
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_sbk_books_are_writable() {
        assert!(super::is_sbk(std::path::Path::new("/books/a.sbk")));
        assert!(super::is_sbk(std::path::Path::new("/books/A.SBK")));
        assert!(!super::is_sbk(std::path::Path::new("/books/a.sfen")));
        assert!(!super::is_sbk(std::path::Path::new("/books/a.zip")));
        assert!(!super::is_sbk(std::path::Path::new("/books/sbk")));
    }

    #[test]
    fn reference_books_are_read_only() {
        let state = super::AppState::default();
        let reference = std::path::Path::new("/books/ref.ybb");
        let book = std::path::Path::new("/books/mine.sbk");
        let other = std::path::Path::new("/books/other.sbk");
        // 閲覧定跡は読めるが書き込めない
        state.allow_read(reference);
        assert!(state.check_readable(reference).is_ok());
        assert!(state.check_writable(reference).is_err());
        // 定跡として開いた・保存先に選んだファイルは読み書きできる
        state.allow_write(book);
        assert!(state.check_readable(book).is_ok());
        assert!(state.check_writable(book).is_ok());
        // 選んでいないファイルはどちらもできない
        assert!(state.check_readable(other).is_err());
        assert!(state.check_writable(other).is_err());
        // 閲覧定跡として選んだあとで定跡として開けば、書き込める
        state.allow_write(reference);
        assert!(state.check_writable(reference).is_ok());
    }

    #[test]
    fn reads_the_current_contents() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.ybb");
        std::fs::write(&p, b"0123456789").unwrap();
        assert_eq!(super::range_of(&p, 2, 3).unwrap(), b"234");
        assert_eq!(super::range_of(&p, 8, 10).unwrap(), b"89");
        assert_eq!(super::stat_of(&p).unwrap().size, 10);
        // 別のファイルで置き換えても、次の読み取りは新しい中身
        let q = dir.path().join("b");
        std::fs::write(&q, b"abc").unwrap();
        std::fs::rename(&q, &p).unwrap();
        assert_eq!(super::range_of(&p, 0, 10).unwrap(), b"abc");
        assert_eq!(super::stat_of(&p).unwrap().size, 3);
        assert!(super::range_of(&dir.path().join("none"), 0, 1).is_err());
    }

    #[test]
    fn decodes_paths() {
        assert_eq!(super::percent_decode("%2FUsers%2F%E5%B0%86%E6%A3%8B%2Fa%20b.sbk").unwrap(), "/Users/将棋/a b.sbk");
        assert_eq!(super::percent_decode("plain").unwrap(), "plain");
        assert!(super::percent_decode("%ZZ").is_err());
    }
}
