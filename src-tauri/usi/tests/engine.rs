//! 偽エンジン (src/bin/fake_usi.rs) で状態の順序を確かめる。

use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use kiricanvas_usi::{Command, Engine, EngineConfig, Event, ExitReason, Position, Score, StopReason};

fn fake() -> &'static str {
    env!("CARGO_BIN_EXE_fake_usi")
}

struct Harness {
    engine: Option<Engine>,
    rx: Receiver<Event>,
    log: tempfile::NamedTempFile,
}

fn start_with(env: &[(&str, &str)], mut config: EngineConfig) -> Harness {
    let log = tempfile::NamedTempFile::new().unwrap();
    config.path = fake().into();
    config.env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    config.env.push(("FAKE_LOG".into(), log.path().to_string_lossy().into_owned()));
    let (tx, rx) = mpsc::channel();
    let engine = Engine::start(config, move |e| {
        let _ = tx.send(e);
    })
    .expect("start");
    Harness { engine: Some(engine), rx, log }
}

fn start(env: &[(&str, &str)]) -> Harness {
    start_with(env, EngineConfig::new(fake()))
}

impl Harness {
    fn engine(&self) -> &Engine {
        self.engine.as_ref().unwrap()
    }

    fn next(&self, timeout_ms: u64) -> Event {
        self.rx.recv_timeout(Duration::from_millis(timeout_ms)).unwrap_or_else(|_| panic!("出来事が {timeout_ms} ms 以内に来ません"))
    }

    /// 条件に合う出来事が来るまで待つ (ほかは捨てる)
    fn wait(&self, timeout_ms: u64, pred: impl Fn(&Event) -> bool) -> Event {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let e = self.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("出来事が来ません");
            if pred(&e) {
                return e;
            }
        }
    }

    fn ready(&self) {
        self.wait(5000, |e| matches!(e, Event::Ready));
    }

    fn received(&self) -> Vec<String> {
        std::fs::read_to_string(self.log.path()).unwrap_or_default().lines().map(str::to_string).collect()
    }

    /// quit (とその直前の stop) より前に受け取ったもの
    fn received_before_quit(&self) -> Vec<String> {
        let mut got = self.received();
        if let Some(i) = got.iter().position(|l| l == "quit") {
            got.truncate(i);
            if got.last().is_some_and(|l| l == "stop") {
                got.pop();
            }
        }
        got
    }

    fn quit(&mut self) {
        self.engine.take().unwrap().quit_and_wait();
    }
}

fn pos(key: &str, moves: &[&str]) -> Position {
    Position { sfen: "startpos".into(), moves: moves.iter().map(|m| m.to_string()).collect(), key: key.into() }
}

#[test]
fn handshake_sends_options_before_isready_and_usinewgame_after_readyok() {
    let mut config = EngineConfig::new(fake());
    config.options = vec![("USI_Hash".into(), "256".into()), ("Threads".into(), "1".into()), ("EvalDir".into(), String::new())];
    let mut h = start_with(&[], config);
    match h.next(3000) {
        Event::Started { info } => {
            assert_eq!(info.name, "FakeEngine 1.0");
            assert!(info.options.iter().any(|o| o.name == "MultiPV" && o.max == Some(5)));
        }
        e => panic!("{e:?}"),
    }
    h.ready();
    h.quit();
    let got = h.received();
    assert_eq!(
        got,
        vec!["usi", "setoption name USI_Hash value 256", "setoption name Threads value 1", "setoption name EvalDir value <empty>", "isready", "usinewgame", "quit"]
    );
}

#[test]
fn analyze_streams_snapshots_and_stop_gives_a_final_one() {
    let mut h = start(&[]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("P1", &["7g7f"]), max_time: None });
    match h.next(2000) {
        Event::Searching { search, key } => {
            assert_eq!((search, key.as_str()), (1, "P1"));
        }
        e => panic!("{e:?}"),
    }
    let snap = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if !s.lines.is_empty()));
    let Event::Snapshot(s) = snap else { unreachable!() };
    assert_eq!(s.search, 1);
    assert_eq!(s.key, "P1");
    assert!(!s.is_final);
    assert_eq!(s.lines[0].multipv, 1);
    assert_eq!(s.lines[0].pv[0], "7g7f");
    assert!(matches!(s.lines[0].score, Some(Score::Cp { .. })));
    // 間引き: 200 ms の間に来る結果は数回まで (偽エンジンは 10 ms ごとに出す)
    let t0 = Instant::now();
    let mut n = 0;
    while t0.elapsed() < Duration::from_millis(300) {
        if let Ok(Event::Snapshot(_)) = h.rx.recv_timeout(Duration::from_millis(20)) {
            n += 1;
        }
    }
    assert!(n <= 5, "300 ms に {n} 回");
    h.engine().send(Command::Stop);
    let fin = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if s.is_final));
    let Event::Snapshot(s) = fin else { unreachable!() };
    assert_eq!(s.stop_reason, Some(StopReason::Requested));
    // stop の直前の info (depth 99) も、その探索の結果として入る
    assert_eq!(s.lines[0].depth, Some(99));
    h.quit();
    let got = h.received();
    assert!(got.contains(&"position startpos moves 7g7f".to_string()));
    assert_eq!(got.iter().filter(|l| *l == "stop").count(), 1);
    assert_eq!(got.iter().filter(|l| *l == "go infinite").count(), 1);
}

#[test]
fn changing_positions_while_searching_sends_only_the_last_one_after_bestmove() {
    let mut h = start(&[]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &["7g7f"]), max_time: None });
    h.wait(2000, |e| matches!(e, Event::Snapshot(_)));
    // 矢印を押し続けたように、続けて 3 局面
    h.engine().send(Command::Analyze { position: pos("B", &["7g7f", "3c3d"]), max_time: None });
    h.engine().send(Command::Analyze { position: pos("C", &["7g7f", "3c3d", "2g2f"]), max_time: None });
    h.engine().send(Command::Analyze { position: pos("D", &["2g2f"]), max_time: None });
    let fin = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if s.is_final));
    let Event::Snapshot(s) = fin else { unreachable!() };
    assert_eq!((s.search, s.key.as_str(), s.stop_reason), (1, "A", Some(StopReason::Replaced)));
    match h.wait(2000, |e| matches!(e, Event::Searching { .. })) {
        Event::Searching { search, key } => assert_eq!((search, key.as_str()), (2, "D")),
        _ => unreachable!(),
    }
    let snap = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if !s.lines.is_empty()));
    let Event::Snapshot(s) = snap else { unreachable!() };
    assert_eq!((s.search, s.key.as_str()), (2, "D"));
    h.quit();
    let got = h.received();
    let positions: Vec<&String> = got.iter().filter(|l| l.starts_with("position")).collect();
    assert_eq!(positions, vec!["position startpos moves 7g7f", "position startpos moves 2g2f"]);
    assert_eq!(h.received_before_quit().iter().filter(|l| *l == "stop").count(), 1);
}

#[test]
fn same_position_again_keeps_searching() {
    let mut h = start(&[]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &["7g7f"]), max_time: None });
    h.wait(2000, |e| matches!(e, Event::Snapshot(_)));
    h.engine().send(Command::Analyze { position: pos("A", &["7g7f"]), max_time: None });
    std::thread::sleep(Duration::from_millis(150));
    h.quit();
    let got = h.received_before_quit();
    assert_eq!(got.iter().filter(|l| *l == "go infinite").count(), 1);
    assert!(!got.iter().any(|l| l == "stop"), "{got:?}");
}

#[test]
fn multipv_lines_are_kept_per_index_and_time_limit_stops() {
    let mut config = EngineConfig::new(fake());
    config.options = vec![("MultiPV".into(), "3".into())];
    let mut h = start_with(&[], config);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &[]), max_time: Some(Duration::from_millis(300)) });
    let fin = h.wait(3000, |e| matches!(e, Event::Snapshot(s) if s.is_final));
    let Event::Snapshot(s) = fin else { unreachable!() };
    assert_eq!(s.stop_reason, Some(StopReason::TimeLimit));
    assert!(s.elapsed_ms >= 250, "{}", s.elapsed_ms);
    // 止める直前の info は multipv 1 だけ (depth 99)。2・3 は前の深さのまま残る
    let idx: Vec<u32> = s.lines.iter().map(|l| l.multipv).collect();
    assert_eq!(idx, vec![1, 2, 3]);
    assert_eq!(s.lines[1].pv[0], "2g2f");
    assert!(s.nodes.is_some() && s.nps == Some(100000));
    h.quit();
    let got = h.received();
    assert!(got.contains(&"position startpos".to_string()));
}

#[test]
fn set_options_while_searching_stops_sends_and_restarts_the_same_position() {
    let mut h = start(&[]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &["7g7f"]), max_time: None });
    h.wait(2000, |e| matches!(e, Event::Snapshot(_)));
    h.engine().send(Command::SetOptions(vec![("MultiPV".into(), "2".into())]));
    let fin = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if s.is_final));
    let Event::Snapshot(s) = fin else { unreachable!() };
    assert_eq!(s.stop_reason, Some(StopReason::Options));
    match h.wait(2000, |e| matches!(e, Event::Searching { .. })) {
        Event::Searching { search, key } => assert_eq!((search, key.as_str()), (2, "A")),
        _ => unreachable!(),
    }
    let snap = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if s.lines.len() == 2));
    assert!(matches!(snap, Event::Snapshot(_)));
    h.quit();
    let got = h.received();
    let i_stop = got.iter().position(|l| l == "stop").unwrap();
    let i_set = got.iter().position(|l| l == "setoption name MultiPV value 2").unwrap();
    let i_go2 = got.iter().rposition(|l| l == "go infinite").unwrap();
    assert!(i_stop < i_set && i_set < i_go2, "{got:?}");
}

#[test]
fn set_options_while_idle_is_sent_right_away() {
    let mut h = start(&[]);
    h.ready();
    h.engine().send(Command::SetOptions(vec![("USI_Hash".into(), "64".into())]));
    std::thread::sleep(Duration::from_millis(100));
    h.quit();
    assert!(h.received().contains(&"setoption name USI_Hash value 64".to_string()));
}

#[test]
fn engine_that_ends_on_its_own_goes_idle() {
    let mut h = start(&[("FAKE_END_AFTER_MS", "100")]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &[]), max_time: None });
    let fin = h.wait(3000, |e| matches!(e, Event::Snapshot(s) if s.is_final));
    let Event::Snapshot(s) = fin else { unreachable!() };
    assert_eq!(s.stop_reason, Some(StopReason::EngineEnded));
    // そのあと新しい局面はふつうに始まる (stop は送らない)
    h.engine().send(Command::Analyze { position: pos("B", &["2g2f"]), max_time: None });
    h.wait(2000, |e| matches!(e, Event::Searching { search: 2, .. }));
    h.quit();
    // 勝手に終わった探索には stop を送らない (quit のときの stop は 2 つ目の探索へのもの)
    let got = h.received();
    let i_go2 = got.iter().rposition(|l| l == "go infinite").unwrap();
    assert!(got.iter().enumerate().all(|(i, l)| l != "stop" || i > i_go2), "{got:?}");
}

#[test]
fn mate_scores_are_passed_through() {
    let mut h = start(&[("FAKE_MATE", "1")]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &[]), max_time: None });
    let snap = h.wait(2000, |e| matches!(e, Event::Snapshot(s) if !s.lines.is_empty()));
    let Event::Snapshot(s) = snap else { unreachable!() };
    assert_eq!(s.lines[0].score, Some(Score::Mate { plies: Some(7), win: true }));
    h.quit();
}

#[test]
fn no_bestmove_after_stop_kills_the_engine() {
    let mut config = EngineConfig::new(fake());
    config.bestmove_timeout = Duration::from_millis(300);
    let mut h = start_with(&[("FAKE_IGNORE_STOP", "1")], config);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &[]), max_time: None });
    h.wait(2000, |e| matches!(e, Event::Snapshot(_)));
    h.engine().send(Command::Stop);
    match h.wait(3000, |e| matches!(e, Event::Exited { .. })) {
        Event::Exited { reason, message, .. } => {
            assert_eq!(reason, ExitReason::Timeout);
            assert!(message.contains("bestmove"), "{message}");
        }
        _ => unreachable!(),
    }
    // 終わった後の操作は何も起こさない
    h.engine().send(Command::Analyze { position: pos("B", &[]), max_time: None });
    assert!(h.rx.recv_timeout(Duration::from_millis(200)).is_err());
    h.quit();
}

#[test]
fn crash_reports_stderr_and_last_line() {
    let mut h = start(&[("FAKE_CRASH_ON_GO", "1")]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &[]), max_time: None });
    match h.wait(3000, |e| matches!(e, Event::Exited { .. })) {
        Event::Exited { reason, message, stderr_tail, last_received } => {
            assert_eq!(reason, ExitReason::Crashed);
            assert!(message.contains("3"), "{message}");
            assert_eq!(stderr_tail, vec!["fatal: eval file not found"]);
            assert_eq!(last_received.as_deref(), Some("readyok"));
        }
        _ => unreachable!(),
    }
    h.quit();
}

#[test]
fn usiok_timeout_kills_the_engine() {
    let mut config = EngineConfig::new(fake());
    config.usiok_timeout = Duration::from_millis(200);
    let mut h = start_with(&[("FAKE_NO_USIOK", "1")], config);
    match h.wait(3000, |e| matches!(e, Event::Exited { .. })) {
        Event::Exited { reason, .. } => assert_eq!(reason, ExitReason::Timeout),
        _ => unreachable!(),
    }
    h.quit();
}

#[test]
fn analyze_before_ready_waits_for_readyok() {
    let mut h = start(&[("FAKE_READY_DELAY_MS", "200")]);
    h.engine().send(Command::Analyze { position: pos("A", &["7g7f"]), max_time: None });
    h.ready();
    h.wait(2000, |e| matches!(e, Event::Searching { search: 1, .. }));
    h.quit();
    let got = h.received();
    let i_new = got.iter().position(|l| l == "usinewgame").unwrap();
    let i_pos = got.iter().position(|l| l.starts_with("position")).unwrap();
    assert!(i_new < i_pos);
}

#[test]
fn quit_while_searching_sends_stop_then_quit_and_log_has_both_directions() {
    let mut h = start(&[]);
    h.ready();
    h.engine().send(Command::Analyze { position: pos("A", &[]), max_time: None });
    h.wait(2000, |e| matches!(e, Event::Snapshot(_)));
    let log = h.engine().log();
    assert!(log.iter().any(|l| l == "> go infinite"));
    assert!(log.iter().any(|l| l.starts_with("< info ")));
    h.quit();
    let got = h.received();
    let i_stop = got.iter().position(|l| l == "stop").unwrap();
    let i_quit = got.iter().position(|l| l == "quit").unwrap();
    assert!(i_stop < i_quit);
}

#[test]
fn probe_returns_name_and_options() {
    let info = kiricanvas_usi::engine::probe(fake(), &[], Duration::from_secs(5)).unwrap();
    assert_eq!(info.name, "FakeEngine 1.0");
    assert_eq!(info.options.len(), 7);
    let err = kiricanvas_usi::engine::probe(fake(), &[("FAKE_NO_USIOK".into(), "1".into())], Duration::from_millis(200)).unwrap_err();
    assert!(err.contains("usi"), "{err}");
    let err = kiricanvas_usi::engine::probe("/nonexistent/engine", &[], Duration::from_millis(200)).unwrap_err();
    assert!(err.contains("起動できません"), "{err}");
}
