//! 検討 (go infinite) の状態機械。
//!
//! 1 つのエンジンにつき 1 本の管理スレッドがプロセスと状態を持つ。画面側 (Tauri のコマンド) からは `Command` を送り、
//! 結果は `Event` で受け取る。USI の状態はここだけが持つ (画面の都合で順序が崩れないように)。
//!
//! | 状態 | 送ってよいもの | 次へ |
//! | --- | --- | --- |
//! | Starting | (`usi` を送った) | `usiok` → setoption をまとめて送り `isready` → Preparing |
//! | Preparing | なし | `readyok` → `usinewgame` → Idle |
//! | Idle | setoption・position+go | `go` → Searching |
//! | Searching | `stop` だけ | `stop` → Stopping。`bestmove` が勝手に来たら Idle |
//! | Stopping | なし | `bestmove` → 次の局面があれば position+go、無ければ Idle |
//! | Quitting | なし | 終わった / 数秒で強制終了 → Dead |
//!
//! - 探索中に局面が変わったら `stop` を 1 回だけ送り、`bestmove` を待ってから **最後の局面だけ** を送る
//! - 1 回の `go` ごとに番号を付け、info はその番号の結果としてだけまとめる。画面へは間引いて送る (既定 100 ms に 1 回。
//!   新しい探索の最初の結果はすぐ)。`bestmove` を受けたら最後の結果を `final: true` で送る
//! - 探索中の setoption は、止めて送ってから同じ局面を考え直す (MultiPV を変えたときの ShogiHome と同じ)

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::parse::{self, Bound, Score, UsiOption};
use crate::process::{EngineProcess, Raw};

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub path: PathBuf,
    /// `usiok` の後、`isready` の前に順に送る設定 (名前, 値)。ボタンは値を空にせず、送らない
    pub options: Vec<(String, String)>,
    pub usiok_timeout: Duration,
    pub readyok_timeout: Duration,
    /// `stop` を送ってから `bestmove` を待つ時間。過ぎたら強制終了
    pub bestmove_timeout: Duration,
    pub quit_timeout: Duration,
    /// 画面へ結果を送る間隔 (これより短い間隔では送らない)
    pub snapshot_interval: Duration,
    /// 通信ログに残す行数
    pub log_capacity: usize,
    /// エンジンに渡す環境変数 (テストの偽エンジンのふるまいの切り替えに使う)
    pub env: Vec<(String, String)>,
}

impl EngineConfig {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            options: Vec::new(),
            usiok_timeout: Duration::from_secs(30),
            readyok_timeout: Duration::from_secs(120),
            bestmove_timeout: Duration::from_secs(5),
            quit_timeout: Duration::from_secs(5),
            snapshot_interval: Duration::from_millis(100),
            log_capacity: 300,
            env: Vec::new(),
        }
    }
}

/// 探索する局面。`sfen` は開始局面 (`"startpos"` も可)、`moves` はそこからの手順 (千日手をエンジンが見られるように毎回まるごと送る)。
/// `key` は探索する局面そのものの SFEN で、画面が結果を突き合わせるのに使う
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Position {
    pub sfen: String,
    pub moves: Vec<String>,
    pub key: String,
}

impl Position {
    fn command(&self) -> String {
        let mut s = if self.sfen == "startpos" { "position startpos".to_string() } else { format!("position sfen {}", self.sfen) };
        if !self.moves.is_empty() {
            s.push_str(" moves ");
            s.push_str(&self.moves.join(" "));
        }
        s
    }
}

#[derive(Debug, Clone)]
pub enum Command {
    /// この局面を考える (考えている最中なら止めてから)。`max_time` を過ぎたら止める (結果は残る)
    Analyze { position: Position, max_time: Option<Duration> },
    Stop,
    /// 設定を変える。探索中なら止めて送ってから同じ局面を考え直す
    SetOptions(Vec<(String, String)>),
    Quit,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub name: String,
    pub author: String,
    pub options: Vec<UsiOption>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    /// 止めるよう言われた
    Requested,
    /// 局面が変わった (次の局面を続けて考える)
    Replaced,
    /// 1 局面あたりの時間が来た
    TimeLimit,
    /// 設定を変えるために止めた (同じ局面を考え直す)
    Options,
    /// `stop` を送っていないのに `bestmove` が来た (詰みを見つけたなど)
    EngineEnded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExitReason {
    /// こちらから終えた
    Quit,
    /// 思っていないときに終わった
    Crashed,
    /// `usiok` / `readyok` / `bestmove` / 終了 を待ちきれず強制終了した
    Timeout,
    /// 書き込めなかった
    WriteFailed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotLine {
    pub multipv: u32,
    pub depth: Option<u32>,
    pub seldepth: Option<u32>,
    /// 探索している局面の手番側から見た値のまま
    pub score: Option<Score>,
    pub bound: Option<Bound>,
    pub nodes: Option<u64>,
    pub time: Option<u64>,
    /// USI のまま (指せるかは画面で確かめて切る)
    pub pv: Vec<String>,
}

/// 1 つの探索の、いまの結果のまとめ
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    /// `go` の番号 (1 から)
    pub search: u64,
    /// 探索している局面 (Position::key)
    pub key: String,
    /// `bestmove` を受けた後 (止めた・時間が来た)。この後この番号の結果は来ない
    #[serde(rename = "final")]
    pub is_final: bool,
    pub stop_reason: Option<StopReason>,
    pub elapsed_ms: u64,
    pub depth: Option<u32>,
    pub nodes: Option<u64>,
    pub nps: Option<u64>,
    pub hashfull: Option<u32>,
    pub lines: Vec<SnapshotLine>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    /// `usiok` を受けた (名前と設定の一覧)
    Started { info: EngineInfo },
    /// `readyok` を受け、`usinewgame` を送った。ここから考えられる
    Ready,
    /// 新しい探索を始めた (画面は前の結果を消す)
    Searching { search: u64, key: String },
    Snapshot(Snapshot),
    /// エンジンが終わった。この後は何も来ない
    Exited {
        reason: ExitReason,
        message: String,
        /// 標準エラーの最後の数十行
        stderr_tail: Vec<String>,
        /// 最後に受け取った行
        last_received: Option<String>,
    },
}

enum Msg {
    Raw(Raw),
    Cmd(Command),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Starting,
    Preparing,
    Idle,
    Searching,
    Stopping,
    Quitting,
    Dead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wait {
    Usiok,
    Readyok,
    Bestmove,
    MaxTime,
    Exit,
}

struct Search {
    snapshot: Snapshot,
    /// 送った局面 (設定を変えて考え直すときにもう一度送る)
    position: Position,
    lines: BTreeMap<u32, SnapshotLine>,
    started: Instant,
    max_time: Option<Duration>,
    dirty: bool,
    last_flush: Option<Instant>,
}

/// 通信ログ (送った `> `、受けた `< `、標準エラー `! `)
#[derive(Default)]
pub struct Log {
    lines: VecDeque<String>,
    capacity: usize,
}

impl Log {
    fn push(&mut self, line: String) {
        if self.lines.len() >= self.capacity.max(1) {
            self.lines.pop_front();
        }
        self.lines.push_back(line);
    }
    pub fn lines(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }
}

struct Driver {
    config: EngineConfig,
    proc_: EngineProcess,
    rx: Receiver<Msg>,
    sink: Box<dyn Fn(Event) + Send>,
    log: Arc<Mutex<Log>>,
    state: State,
    deadline: Option<(Instant, Wait)>,
    info: EngineInfo,
    search_counter: u64,
    current: Option<Search>,
    /// `bestmove` の後に考える局面 (何度変わっても最後の 1 つ)
    pending: Option<(Position, Option<Duration>)>,
    /// `bestmove` の後に送る設定
    pending_options: Vec<(String, String)>,
    stop_reason: Option<StopReason>,
    stderr_tail: VecDeque<String>,
    /// 標準エラーが閉じた (これより後に行は来ない)
    stderr_done: bool,
    last_received: Option<String>,
}

const STDERR_TAIL: usize = 40;
/// 異常終了を知らせる前に、標準エラーの残りの行を待つ上限
const STDERR_DRAIN: Duration = Duration::from_millis(300);

/// 論理 CPU の数 (Threads の上限)
pub fn cpu_count() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
}

/// Threads をこの機械の論理 CPU の数までに抑える (ほかはそのまま)
pub fn clamp_options(options: &[(String, String)], cpus: usize) -> Vec<(String, String)> {
    options
        .iter()
        .map(|(k, v)| {
            if k.eq_ignore_ascii_case("threads") {
                if let Ok(n) = v.trim().parse::<usize>() {
                    return (k.clone(), n.clamp(1, cpus.max(1)).to_string());
                }
            }
            (k.clone(), v.clone())
        })
        .collect()
}

impl Driver {
    fn emit(&self, e: Event) {
        (self.sink)(e);
    }

    fn log(&self, line: String) {
        self.log.lock().unwrap().push(line);
    }

    fn write(&mut self, line: &str) -> bool {
        self.log(format!("> {line}"));
        if let Err(msg) = self.proc_.write_line(line) {
            self.die(ExitReason::WriteFailed, msg);
            return false;
        }
        true
    }

    /// 強制終了して Exited を知らせる
    fn die(&mut self, reason: ExitReason, message: String) {
        if self.state == State::Dead {
            return;
        }
        self.proc_.kill_tree();
        self.finish(reason, message);
    }

    fn finish(&mut self, reason: ExitReason, message: String) {
        self.state = State::Dead;
        self.deadline = None;
        self.current = None;
        self.pending = None;
        self.emit(Event::Exited { reason, message, stderr_tail: self.stderr_tail.iter().cloned().collect(), last_received: self.last_received.clone() });
    }

    fn run(mut self) {
        loop {
            let now = Instant::now();
            let mut wake = now + Duration::from_secs(3600);
            if let Some((t, _)) = self.deadline {
                wake = wake.min(t);
            }
            if let Some(s) = &self.current {
                if s.dirty {
                    wake = wake.min(s.last_flush.map_or(now, |t| t + self.config.snapshot_interval));
                }
            }
            match self.rx.recv_timeout(wake.saturating_duration_since(now)) {
                Ok(Msg::Raw(r)) => self.on_raw(r),
                Ok(Msg::Cmd(c)) => self.on_command(c),
                Err(RecvTimeoutError::Timeout) => {}
                // 持ち手が捨てられた: 終える
                Err(RecvTimeoutError::Disconnected) => self.on_command(Command::Quit),
            }
            self.tick();
            if self.state == State::Dead {
                return;
            }
        }
    }

    fn tick(&mut self) {
        if self.state == State::Dead {
            return;
        }
        let now = Instant::now();
        if let Some((t, wait)) = self.deadline {
            if now >= t {
                self.deadline = None;
                match wait {
                    Wait::Usiok => self.die(ExitReason::Timeout, format!("usi に応答がありません ({} 秒)", self.config.usiok_timeout.as_secs())),
                    Wait::Readyok => self.die(ExitReason::Timeout, format!("isready に応答がありません ({} 秒)", self.config.readyok_timeout.as_secs())),
                    Wait::Bestmove => self.die(ExitReason::Timeout, format!("stop を送っても bestmove が来ません ({} 秒)", self.config.bestmove_timeout.as_secs())),
                    Wait::Exit => {
                        self.proc_.kill_tree();
                        self.finish(ExitReason::Quit, "quit に応答がないので強制終了しました".into());
                    }
                    Wait::MaxTime => self.request_stop(StopReason::TimeLimit),
                }
                if self.state == State::Dead {
                    return;
                }
            }
        }
        // 結果の間引き: 間隔が空いていれば送る
        let due = match &self.current {
            Some(s) if s.dirty => s.last_flush.map_or(true, |t| now >= t + self.config.snapshot_interval),
            _ => false,
        };
        if due {
            self.flush();
        }
    }

    fn flush(&mut self) {
        let Some(s) = self.current.as_mut() else { return };
        s.snapshot.elapsed_ms = s.started.elapsed().as_millis() as u64;
        s.snapshot.lines = s.lines.values().cloned().collect();
        s.dirty = false;
        s.last_flush = Some(Instant::now());
        let snap = s.snapshot.clone();
        self.emit(Event::Snapshot(snap));
    }

    fn on_raw(&mut self, raw: Raw) {
        match raw {
            Raw::Err(line) => self.on_stderr(line),
            Raw::ErrEof => self.stderr_done = true,
            Raw::Eof => {
                let status = self.proc_.wait_timeout(Duration::from_millis(500));
                let code = status.and_then(|s| s.code());
                if self.state == State::Quitting {
                    self.finish(ExitReason::Quit, "エンジンを終了しました".into());
                } else {
                    let how = match code {
                        Some(c) => format!("終了コード {c}"),
                        None => "シグナルで終了".to_string(),
                    };
                    self.proc_.kill_tree();
                    self.drain_stderr();
                    self.finish(ExitReason::Crashed, format!("エンジンが終了しました ({how})"));
                }
            }
            Raw::Out(line) => {
                self.log(format!("< {line}"));
                self.last_received = Some(line.clone());
                self.on_line(&line);
            }
        }
    }

    fn on_stderr(&mut self, line: String) {
        if self.stderr_tail.len() >= STDERR_TAIL {
            self.stderr_tail.pop_front();
        }
        self.log(format!("! {line}"));
        self.stderr_tail.push_back(line);
    }

    /// 異常終了を知らせる前に、標準エラーの残りの行を受け取る。
    /// 標準出力と標準エラーは別のスレッドが読むので、標準出力の終わりが先に届くと、落ちた理由の行 (標準エラーの最後の行) が
    /// 知らせに入らない。標準エラーが閉じるまで待つ (上限 STDERR_DRAIN。プロセスは止めてあるので、ふつうはすぐ閉じる)。
    /// その間に届いた操作は捨てる (このあと Dead になり、どのみち何も起こさない)
    fn drain_stderr(&mut self) {
        let until = Instant::now() + STDERR_DRAIN;
        while !self.stderr_done {
            match self.rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(Msg::Raw(Raw::Err(line))) => self.on_stderr(line),
                Ok(Msg::Raw(Raw::ErrEof)) => self.stderr_done = true,
                Ok(_) => {}
                Err(_) => break,
            }
        }
    }

    fn on_line(&mut self, line: &str) {
        match self.state {
            State::Starting => {
                if let Some((k, v)) = parse::parse_id(line) {
                    if k == "name" {
                        self.info.name = v;
                    } else {
                        self.info.author = v;
                    }
                } else if let Some(o) = parse::parse_option(line) {
                    self.info.options.push(o);
                } else if line.trim() == "usiok" {
                    self.deadline = None;
                    self.emit(Event::Started { info: self.info.clone() });
                    let opts = clamp_options(&self.config.options, cpu_count());
                    for (k, v) in &opts {
                        if !self.write(&parse::setoption_line(k, Some(v))) {
                            return;
                        }
                    }
                    if self.write("isready") {
                        self.state = State::Preparing;
                        self.deadline = Some((Instant::now() + self.config.readyok_timeout, Wait::Readyok));
                    }
                }
            }
            State::Preparing => {
                if line.trim() == "readyok" {
                    self.deadline = None;
                    if self.write("usinewgame") {
                        self.state = State::Idle;
                        self.emit(Event::Ready);
                        self.start_pending();
                    }
                }
            }
            State::Searching | State::Stopping => {
                if line.starts_with("info") {
                    self.on_info(line);
                } else if parse::parse_bestmove(line).is_some() {
                    self.on_bestmove();
                }
            }
            // 待機中・終了中に来る行 (遅れて来た info など) は捨てる
            State::Idle | State::Quitting | State::Dead => {}
        }
    }

    fn on_info(&mut self, line: &str) {
        let Some(s) = self.current.as_mut() else { return };
        let info = parse::parse_info(line);
        let snap = &mut s.snapshot;
        if let Some(v) = info.nodes {
            snap.nodes = Some(v);
        }
        if let Some(v) = info.nps {
            snap.nps = Some(v);
        }
        if let Some(v) = info.hashfull {
            snap.hashfull = Some(v);
        }
        if let Some(d) = info.depth {
            snap.depth = Some(snap.depth.map_or(d, |x| x.max(d)));
        }
        if info.has_pv() {
            let k = info.multipv.unwrap_or(1).max(1);
            s.lines.insert(
                k,
                SnapshotLine {
                    multipv: k,
                    depth: info.depth,
                    seldepth: info.seldepth,
                    score: info.score,
                    bound: info.bound,
                    nodes: info.nodes,
                    time: info.time,
                    pv: info.pv.unwrap_or_default(),
                },
            );
            s.dirty = true;
        } else if info.nodes.is_some() || info.nps.is_some() || info.hashfull.is_some() {
            s.dirty = true;
        }
    }

    fn on_bestmove(&mut self) {
        self.deadline = None;
        let reason = self.stop_reason.take().unwrap_or(StopReason::EngineEnded);
        if let Some(s) = self.current.as_mut() {
            s.snapshot.is_final = true;
            s.snapshot.stop_reason = Some(reason);
            s.dirty = true;
        }
        self.flush();
        self.current = None;
        self.state = State::Idle;
        let opts = std::mem::take(&mut self.pending_options);
        for (k, v) in clamp_options(&opts, cpu_count()) {
            if !self.write(&parse::setoption_line(&k, Some(&v))) {
                return;
            }
        }
        self.start_pending();
    }

    fn start_pending(&mut self) {
        if self.state != State::Idle {
            return;
        }
        if let Some((pos, max)) = self.pending.take() {
            self.start_search(pos, max);
        }
    }

    fn start_search(&mut self, position: Position, max_time: Option<Duration>) {
        self.search_counter += 1;
        let search = self.search_counter;
        let key = position.key.clone();
        if !self.write(&position.command()) || !self.write("go infinite") {
            return;
        }
        self.state = State::Searching;
        self.stop_reason = None;
        let now = Instant::now();
        self.deadline = max_time.map(|t| (now + t, Wait::MaxTime));
        self.current = Some(Search {
            snapshot: Snapshot { search, key: key.clone(), is_final: false, stop_reason: None, elapsed_ms: 0, depth: None, nodes: None, nps: None, hashfull: None, lines: Vec::new() },
            position,
            lines: BTreeMap::new(),
            started: now,
            max_time,
            dirty: false,
            last_flush: None,
        });
        self.emit(Event::Searching { search, key });
    }

    /// 探索中なら `stop` を 1 回だけ送る
    fn request_stop(&mut self, reason: StopReason) {
        if self.state != State::Searching {
            return;
        }
        self.stop_reason = Some(reason);
        if self.write("stop") {
            self.state = State::Stopping;
            self.deadline = Some((Instant::now() + self.config.bestmove_timeout, Wait::Bestmove));
        }
    }

    fn on_command(&mut self, cmd: Command) {
        match cmd {
            Command::Analyze { position, max_time } => match self.state {
                State::Idle => self.start_search(position, max_time),
                State::Searching => {
                    // 同じ局面をもう一度言われただけなら、そのまま考え続ける
                    if self.current.as_ref().is_some_and(|s| s.snapshot.key == position.key && s.max_time == max_time) {
                        return;
                    }
                    self.pending = Some((position, max_time));
                    self.request_stop(StopReason::Replaced);
                }
                State::Starting | State::Preparing | State::Stopping => self.pending = Some((position, max_time)),
                State::Quitting | State::Dead => {}
            },
            Command::Stop => {
                self.pending = None;
                self.request_stop(StopReason::Requested);
            }
            Command::SetOptions(opts) => match self.state {
                State::Starting => self.config.options.extend(opts),
                State::Preparing | State::Stopping => self.pending_options.extend(opts),
                State::Idle => {
                    for (k, v) in clamp_options(&opts, cpu_count()) {
                        if !self.write(&parse::setoption_line(&k, Some(&v))) {
                            return;
                        }
                    }
                }
                State::Searching => {
                    self.pending_options.extend(opts);
                    // 止めて送ってから、同じ局面を考え直す (局面が変わる途中なら、その新しい局面を考える)
                    if self.pending.is_none() {
                        if let Some(s) = &self.current {
                            self.pending = Some((s.position.clone(), s.max_time));
                        }
                    }
                    self.request_stop(StopReason::Options);
                }
                State::Quitting | State::Dead => {}
            },
            Command::Quit => {
                if matches!(self.state, State::Quitting | State::Dead) {
                    return;
                }
                if self.state == State::Searching {
                    let _ = self.write("stop");
                }
                if self.state != State::Dead && self.write("quit") {
                    self.state = State::Quitting;
                    self.current = None;
                    self.pending = None;
                    self.deadline = Some((Instant::now() + self.config.quit_timeout, Wait::Exit));
                }
            }
        }
    }
}

/// 1 つのエンジン。捨てると `quit` を送る (終わるのは待たない。待つなら `quit_and_wait`)
pub struct Engine {
    tx: Sender<Msg>,
    thread: Option<JoinHandle<()>>,
    log: Arc<Mutex<Log>>,
}

impl Engine {
    /// 起動して `usi` を送る。起動できなければ Err。それ以降の出来事 (usiok・結果・終了) は `sink` で知らせる
    pub fn start(config: EngineConfig, sink: impl Fn(Event) + Send + 'static) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let mut proc_ = EngineProcess::spawn(&config.path, &config.env, tx.clone(), Msg::Raw)?;
        let log = Arc::new(Mutex::new(Log { lines: VecDeque::new(), capacity: config.log_capacity }));
        log.lock().unwrap().push("> usi".into());
        proc_.write_line("usi")?;
        let usiok_timeout = config.usiok_timeout;
        let driver = Driver {
            config,
            proc_,
            rx,
            sink: Box::new(sink),
            log: log.clone(),
            state: State::Starting,
            deadline: Some((Instant::now() + usiok_timeout, Wait::Usiok)),
            info: EngineInfo::default(),
            search_counter: 0,
            current: None,
            pending: None,
            pending_options: Vec::new(),
            stop_reason: None,
            stderr_tail: VecDeque::new(),
            stderr_done: false,
            last_received: None,
        };
        let thread = std::thread::Builder::new().name("usi-driver".into()).spawn(move || driver.run()).map_err(|e| e.to_string())?;
        Ok(Self { tx, thread: Some(thread), log })
    }

    pub fn send(&self, cmd: Command) {
        let _ = self.tx.send(Msg::Cmd(cmd));
    }

    /// 通信ログ (最後の数百行)
    pub fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().lines()
    }

    /// `quit` を送り、終わる (強制終了を含む) まで待つ
    pub fn quit_and_wait(mut self) {
        self.send(Command::Quit);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Cmd(Command::Quit));
    }
}

/// エンジンを起動して名前と設定の一覧だけ受け取り、すぐ終える (登録の画面用)
pub fn probe(path: impl Into<PathBuf>, env: &[(String, String)], timeout: Duration) -> Result<EngineInfo, String> {
    let mut config = EngineConfig::new(path);
    config.usiok_timeout = timeout;
    config.env = env.to_vec();
    let (tx, rx) = mpsc::channel::<Event>();
    let engine = Engine::start(config, move |e| {
        let _ = tx.send(e);
    })?;
    let deadline = Instant::now() + timeout + Duration::from_secs(1);
    let result = loop {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Event::Started { info }) => break Ok(info),
            Ok(Event::Exited { message, stderr_tail, .. }) => {
                let tail = stderr_tail.last().map(|s| format!(" / {s}")).unwrap_or_default();
                break Err(format!("{message}{tail}"));
            }
            Ok(_) => {}
            Err(_) => break Err("usi に応答がありません".into()),
        }
    };
    engine.quit_and_wait();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn position_command() {
        let p = Position { sfen: "startpos".into(), moves: vec!["7g7f".into(), "3c3d".into()], key: "k".into() };
        assert_eq!(p.command(), "position startpos moves 7g7f 3c3d");
        let p = Position { sfen: "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1".into(), moves: vec![], key: "k".into() };
        assert_eq!(p.command(), "position sfen lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1");
    }

    #[test]
    fn threads_are_clamped_to_cpus() {
        let o = vec![("Threads".to_string(), "64".to_string()), ("USI_Hash".to_string(), "1024".to_string()), ("threads".to_string(), "0".to_string())];
        let c = clamp_options(&o, 8);
        assert_eq!(c[0].1, "8");
        assert_eq!(c[1].1, "1024");
        assert_eq!(c[2].1, "1");
    }

    #[test]
    fn log_keeps_the_last_lines() {
        let mut l = Log { lines: VecDeque::new(), capacity: 2 };
        l.push("a".into());
        l.push("b".into());
        l.push("c".into());
        assert_eq!(l.lines(), vec!["b", "c"]);
    }
}
