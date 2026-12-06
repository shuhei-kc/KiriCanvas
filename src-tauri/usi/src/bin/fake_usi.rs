//! テスト用の偽エンジン (テストで実際のエンジンは動かさない)。
//! ふるまいを環境変数で切り替える:
//!
//! | 変数 | ふるまい |
//! | --- | --- |
//! | `FAKE_LOG=<path>` | 受け取ったコマンドを 1 行ずつ追記する (検証用) |
//! | `FAKE_NO_USIOK=1` | `usi` に答えない |
//! | `FAKE_READY_DELAY_MS=<n>` | `readyok` を n ミリ秒遅らせる |
//! | `FAKE_IGNORE_STOP=1` | `stop` に `bestmove` を返さない |
//! | `FAKE_CRASH_ON_GO=1` | `go` を受けたら標準エラーに書いて異常終了する |
//! | `FAKE_END_AFTER_MS=<n>` | `go infinite` でも n ミリ秒で勝手に `bestmove` を返す (詰みを見つけたエンジンのまね) |
//! | `FAKE_MATE=1` | 1 番目の読み筋を `score mate` にする |
//! | `FAKE_INTERVAL_MS=<n>` | info を出す間隔 (既定 10) |
//!
//! MultiPV は `setoption name MultiPV` の値に従う。読み筋は開始局面から指せる手で作る (画面側の検証も通る)。
//! 評価値は手番側から見た値で、深さと一緒に増える (depth × 10 + 候補の番号で決まる。符号の確認に使う)。

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn env_flag(name: &str) -> bool {
    std::env::var(name).as_deref() == Ok("1")
}

fn env_ms(name: &str) -> Option<u64> {
    std::env::var(name).ok().and_then(|v| v.parse().ok())
}

struct Out(Mutex<std::io::Stdout>);

impl Out {
    fn line(&self, s: &str) {
        let mut o = self.0.lock().unwrap();
        let _ = writeln!(o, "{s}");
        let _ = o.flush();
    }
}

const PVS: [&str; 5] = ["7g7f 3c3d 2g2f 8c8d", "2g2f 8c8d 7g7f", "2h6h 3c3d 7g7f", "5i6h 8c8d", "6i7h 3c3d"];

fn main() {
    let log_path = std::env::var("FAKE_LOG").ok();
    let log = |line: &str| {
        if let Some(p) = &log_path {
            if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(p) {
                let _ = writeln!(f, "{line}");
            }
        }
    };
    let out = Arc::new(Out(Mutex::new(std::io::stdout())));
    let searching = Arc::new(AtomicBool::new(false));
    let mut multipv: u32 = 1;
    let interval = Duration::from_millis(env_ms("FAKE_INTERVAL_MS").unwrap_or(10));
    let stdin = std::io::stdin();
    for raw in stdin.lock().lines() {
        let Ok(line) = raw else { break };
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        log(&line);
        let mut words = line.split_whitespace();
        match words.next().unwrap_or("") {
            "usi" => {
                if env_flag("FAKE_NO_USIOK") {
                    continue;
                }
                out.line("id name FakeEngine 1.0");
                out.line("id author KiriCanvas tests");
                out.line("option name USI_Hash type spin default 16 min 1 max 1024");
                out.line("option name USI_Ponder type check default true");
                out.line("option name Threads type spin default 1 min 1 max 64");
                out.line("option name MultiPV type spin default 1 min 1 max 5");
                out.line("option name EvalDir type string default eval");
                out.line("option name Style type combo default Normal var Solid var Normal var Risky");
                out.line("option name ClearHash type button");
                out.line("usiok");
            }
            "isready" => {
                if let Some(ms) = env_ms("FAKE_READY_DELAY_MS") {
                    std::thread::sleep(Duration::from_millis(ms));
                }
                out.line("readyok");
            }
            "setoption" => {
                // setoption name X value V
                let w: Vec<&str> = line.split_whitespace().collect();
                if w.get(2) == Some(&"MultiPV") {
                    multipv = w.get(4).and_then(|v| v.parse().ok()).unwrap_or(1).clamp(1, PVS.len() as u32);
                }
            }
            "position" | "usinewgame" => {}
            "go" => {
                if env_flag("FAKE_CRASH_ON_GO") {
                    eprintln!("fatal: eval file not found");
                    std::process::exit(3);
                }
                searching.store(true, Ordering::SeqCst);
                let out = out.clone();
                let searching = searching.clone();
                let mate = env_flag("FAKE_MATE");
                let end_after = env_ms("FAKE_END_AFTER_MS").map(Duration::from_millis);
                std::thread::spawn(move || {
                    let start = std::time::Instant::now();
                    let mut depth = 0u32;
                    let mut nodes = 0u64;
                    while searching.load(Ordering::SeqCst) {
                        depth += 1;
                        for k in 1..=multipv {
                            nodes += 1000;
                            let score = if mate && k == 1 { "score mate 7".to_string() } else { format!("score cp {}", depth as i64 * 10 + k as i64) };
                            out.line(&format!(
                                "info depth {depth} seldepth {} multipv {k} {score} nodes {nodes} nps 100000 time {} hashfull {} pv {}",
                                depth + 3,
                                start.elapsed().as_millis(),
                                (depth * 7).min(999),
                                PVS[(k - 1) as usize]
                            ));
                        }
                        if let Some(t) = end_after {
                            if start.elapsed() >= t && searching.swap(false, Ordering::SeqCst) {
                                out.line("bestmove 7g7f");
                                return;
                            }
                        }
                        std::thread::sleep(interval);
                    }
                });
            }
            "stop" => {
                if env_flag("FAKE_IGNORE_STOP") {
                    continue;
                }
                if searching.swap(false, Ordering::SeqCst) {
                    // 止める直前の結果 (bestmove の前に info が来るエンジンのまね)
                    std::thread::sleep(interval);
                    out.line("info depth 99 score cp 999 pv 7g7f");
                    out.line("bestmove 7g7f ponder 3c3d");
                }
            }
            "quit" => break,
            _ => {}
        }
    }
    std::thread::sleep(Duration::from_millis(20));
}
