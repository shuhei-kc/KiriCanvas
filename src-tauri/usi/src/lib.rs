//! USI エンジンとのやりとり。
//!
//! ```text
//!   画面 (TS)      ← 間引いた結果 (Event::Snapshot) / → 操作 (Command)
//!   engine.rs      状態機械と検討 (1 つの検討 = 1 つの番号)。いま送ってよいコマンドだけを送る
//!   process.rs     起動・標準入出力・終了・強制終了 (子プロセスごと)。標準エラーも読み続ける
//!   parse.rs       info / option / id / bestmove の読み取り
//! ```
//!
//! Tauri には依らない (`cargo test` で偽エンジン `fake_usi` を起動して確かめる)。
//! 画面へ送る型 (Snapshot など) は serde で JSON にする。

pub mod engine;
pub mod option_files;
pub mod parse;
pub mod process;

pub use engine::{Command, Engine, EngineConfig, EngineInfo, Event, ExitReason, Position, Snapshot, SnapshotLine, StopReason};
pub use option_files::{find_option_files, OptionEntry, OptionFile};
pub use parse::{Bound, Score, UsiOption, UsiOptionType};
