//! エンジン検討のコマンド (デスクトップ版だけ)。USI の層は `usi/` (kiricanvas-usi クレート。Tauri に依らずテストする)。
//!
//! - 起動できるのは、ダイアログで選んだ実行ファイルだけ (選んだものはアプリの設定フォルダの engines.json に覚え、
//!   次の起動でも使える)。画面はそのパスに結び付けて登録 (表示名・USI オプションなど) を覚える
//! - エンジンは同時に複数 (検討の主エンジンと副エンジン)。起動ごとに番号 (id) を付け、以後の操作は id で行う。
//!   出来事は `kiricanvas://engine` で画面へ送る (`{ id, event }`)
//! - アプリを終えるときは必ず全部止める (lib.rs の RunEvent::Exit)

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use kiricanvas_usi::{Command, Engine, EngineConfig, EngineInfo, Event, OptionFile, Position};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::blocking;

pub const EVENT_NAME: &str = "kiricanvas://engine";
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
/// 同時に動かせる数 (ShogiHome の検討と同じ: 主 1 + 副 3)
const MAX_ENGINES: usize = 4;

#[derive(Default)]
pub struct EngineSlot {
    engines: Mutex<HashMap<u64, Engine>>,
    /// 起動ごとの番号 (画面が古い出来事を捨てるため)
    ids: AtomicU64,
}

#[derive(serde::Serialize, Clone)]
struct Envelope<'a> {
    id: u64,
    event: &'a Event,
}

/// 画面から受け取る設定 (名前, 値)
pub type Options = Vec<(String, String)>;

#[derive(serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Timeouts {
    pub usiok_sec: Option<u64>,
    pub readyok_sec: Option<u64>,
    pub bestmove_sec: Option<u64>,
    pub quit_sec: Option<u64>,
}

/// 登録の画面に返すもの: 申告と、フォルダにある設定ファイル (やねうら王が setoption を上書きするもの)
#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub info: EngineInfo,
    pub option_files: Vec<OptionFile>,
}

// ---- 覚えている実行ファイル --------------------------------------------------------

fn engines_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("engines.json"))
}

fn load_known(app: &AppHandle) -> Vec<String> {
    engines_file(app).ok().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn store_known(app: &AppHandle, known: &[String]) -> Result<(), String> {
    let path = engines_file(app)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("エンジンを覚えられませんでした: {e}"))?;
    }
    crate::work::write_atomic(&path, serde_json::to_string_pretty(known).map_err(|e| e.to_string())?.as_bytes())
}

fn check_known(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    if !load_known(app).iter().any(|p| p == path) {
        return Err("このエンジンは選ばれていません (「登録…」から選び直してください)".into());
    }
    let p = PathBuf::from(path);
    if !p.is_file() {
        return Err(format!("エンジンの実行ファイルが見つかりません: {path}"));
    }
    Ok(p)
}

/// エンジンの実行ファイルを選ぶ。選んだものを覚え、パスを返す
#[tauri::command]
pub async fn engine_pick(app: AppHandle) -> Result<Option<String>, String> {
    let a = app.clone();
    let picked = blocking(move || Ok(crate::file_dialog(&a).set_title("エンジンの実行ファイル").blocking_pick_file().and_then(|p| p.into_path().ok()))).await?;
    let Some(path) = picked else { return Ok(None) };
    let path = path.to_string_lossy().into_owned();
    let mut known = load_known(&app);
    if !known.contains(&path) {
        known.insert(0, path.clone());
        known.truncate(16);
        store_known(&app, &known)?;
    }
    Ok(Some(path))
}

/// 覚えている実行ファイル (新しい順)。見つからないものも返す (画面で知らせる)
#[tauri::command]
pub fn engine_known(app: AppHandle) -> Vec<String> {
    load_known(&app)
}

/// 起動して名前と設定の一覧だけ受け取り、すぐ終える。フォルダの設定ファイルも添える (登録の画面用)
#[tauri::command]
pub async fn engine_probe(app: AppHandle, path: String) -> Result<ProbeResult, String> {
    let p = check_known(&app, &path)?;
    blocking(move || {
        let info = kiricanvas_usi::engine::probe(&p, &[], PROBE_TIMEOUT)?;
        Ok(ProbeResult { info, option_files: kiricanvas_usi::find_option_files(&p) })
    })
    .await
}

/// 論理 CPU の数 (Threads の上限)
#[tauri::command]
pub fn engine_cpu_count() -> usize {
    kiricanvas_usi::engine::cpu_count()
}

fn take_engine(slot: &EngineSlot, id: u64) -> Option<Engine> {
    slot.engines.lock().unwrap().remove(&id)
}

fn take_all(slot: &EngineSlot) -> Vec<Engine> {
    slot.engines.lock().unwrap().drain().map(|(_, e)| e).collect()
}

/// 何台かまとめて終える (待つのは並行に。1 台ごとの上限は quit_timeout)
fn quit_all(engines: Vec<Engine>) {
    let handles: Vec<_> = engines.into_iter().map(|e| std::thread::spawn(move || e.quit_and_wait())).collect();
    for h in handles {
        let _ = h.join();
    }
}

/// 起動する。出来事は EVENT_NAME で届く。返すのは起動の番号 (id)
#[tauri::command]
pub async fn engine_start(app: AppHandle, slot: State<'_, EngineSlot>, path: String, options: Options, timeouts: Option<Timeouts>) -> Result<u64, String> {
    let p = check_known(&app, &path)?;
    if slot.engines.lock().unwrap().len() >= MAX_ENGINES {
        return Err(format!("同時に動かせるエンジンは {MAX_ENGINES} 台までです"));
    }
    let id = slot.ids.fetch_add(1, Ordering::SeqCst) + 1;
    let mut config = EngineConfig::new(p);
    config.options = options;
    let t = timeouts.unwrap_or_default();
    if let Some(s) = t.usiok_sec {
        config.usiok_timeout = Duration::from_secs(s.clamp(1, 600));
    }
    if let Some(s) = t.readyok_sec {
        config.readyok_timeout = Duration::from_secs(s.clamp(1, 3600));
    }
    if let Some(s) = t.bestmove_sec {
        config.bestmove_timeout = Duration::from_secs(s.clamp(1, 60));
    }
    if let Some(s) = t.quit_sec {
        config.quit_timeout = Duration::from_secs(s.clamp(1, 60));
    }
    let emitter = app.clone();
    let engine = Engine::start(config, move |event| {
        let _ = emitter.emit(EVENT_NAME, Envelope { id, event: &event });
    })?;
    slot.engines.lock().unwrap().insert(id, engine);
    Ok(id)
}

fn with_engine(slot: &EngineSlot, id: u64, f: impl FnOnce(&Engine)) -> Result<(), String> {
    match slot.engines.lock().unwrap().get(&id) {
        Some(e) => {
            f(e);
            Ok(())
        }
        None => Err("エンジンが動いていません".into()),
    }
}

/// この局面を考える。sfen は開始局面 (startpos 可)、moves はそこからの手順、key は探索する局面の SFEN (結果の突き合わせ用)
#[tauri::command]
pub fn engine_analyze(slot: State<'_, EngineSlot>, id: u64, sfen: String, moves: Vec<String>, key: String, max_ms: Option<u64>) -> Result<(), String> {
    if key.is_empty() {
        return Err("局面がありません".into());
    }
    with_engine(&slot, id, |e| e.send(Command::Analyze { position: Position { sfen, moves, key }, max_time: max_ms.map(Duration::from_millis) }))
}

#[tauri::command]
pub fn engine_stop(slot: State<'_, EngineSlot>, id: u64) -> Result<(), String> {
    with_engine(&slot, id, |e| e.send(Command::Stop))
}

#[tauri::command]
pub fn engine_set_options(slot: State<'_, EngineSlot>, id: u64, options: Options) -> Result<(), String> {
    with_engine(&slot, id, |e| e.send(Command::SetOptions(options)))
}

/// 終える (終わるまで待つ。応答が無ければ強制終了)。動いていなければ何もしない
#[tauri::command]
pub async fn engine_quit(slot: State<'_, EngineSlot>, id: u64) -> Result<(), String> {
    if let Some(e) = take_engine(&slot, id) {
        blocking(move || {
            e.quit_and_wait();
            Ok(())
        })
        .await?;
    }
    Ok(())
}

/// 全部終える
#[tauri::command]
pub async fn engine_quit_all(slot: State<'_, EngineSlot>) -> Result<(), String> {
    let all = take_all(&slot);
    if !all.is_empty() {
        blocking(move || {
            quit_all(all);
            Ok(())
        })
        .await?;
    }
    Ok(())
}

/// 通信ログ (送った `> `、受け取った `< `、標準エラー `! ` の最後の数百行)
#[tauri::command]
pub fn engine_log(slot: State<'_, EngineSlot>, id: u64) -> Vec<String> {
    slot.engines.lock().unwrap().get(&id).map(|e| e.log()).unwrap_or_default()
}

/// アプリを終えるとき (lib.rs): 動いていれば全部止める
pub fn shutdown(slot: &EngineSlot) {
    quit_all(take_all(slot));
}
