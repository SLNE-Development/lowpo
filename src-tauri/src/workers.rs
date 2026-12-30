//! Worker processes of files.run: hidden instances of this program (`lowpo work`, see `cli.rs`) that take one job per
//! line on standard input and answer with one JSON line on standard output. The page that started them hands out the
//! files (src/batch/workers.ts).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::json;
use tauri::{AppHandle, Emitter, State};

use crate::bridge::MAIN_WINDOW;
use crate::process_job::ProcessJob;

/// `{ id, line }`: a line a worker printed.
pub const LINE_EVENT: &str = "worker://line";
/// `{ id, code, stderr }`: a worker has ended. Comes after its last line.
pub const END_EVENT: &str = "worker://end";
const MAX_STDERR: usize = 8 * 1024;

struct Worker {
  stdin: ChildStdin,
  child: Arc<Mutex<Child>>,
  /// None if the system refused it; then only `kill` ends the worker.
  job: Option<ProcessJob>,
}

/// The running workers by the id their starter gave them. They end with this process.
#[derive(Default)]
pub struct Workers(Arc<Mutex<HashMap<String, Worker>>>);

fn command() -> std::io::Result<Command> {
  let mut command = Command::new(std::env::current_exe()?);
  command.arg("work").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
  Ok(command)
}

/// Starts a worker. `memory_mb`: the most memory its processes may use together (Windows only).
#[tauri::command]
pub fn worker_start(app: AppHandle, workers: State<'_, Workers>, id: String, agent: Option<String>, memory_mb: Option<u64>) -> Result<(), String> {
  let failed = |e: std::io::Error| format!("Could not start a worker process: {e}");
  let mut command = command().map_err(failed)?;
  if let Some(agent) = agent {
    command.env("LOWPO_AGENT", agent);
  }
  let mut child = command.spawn().map_err(failed)?;
  let job = ProcessJob::around(&child, memory_mb.map(|mb| mb.saturating_mul(1024 * 1024)))
    .inspect_err(|e| log::warn!("A worker process runs without limits: {e}"))
    .ok();
  let stdin = child.stdin.take().ok_or("no stdin")?;
  let stdout = child.stdout.take().ok_or("no stdout")?;
  let mut stderr = child.stderr.take().ok_or("no stderr")?;
  let child = Arc::new(Mutex::new(child));
  workers.0.lock().unwrap().insert(id.clone(), Worker { stdin, child: child.clone(), job });

  let notes = Arc::new(Mutex::new(Vec::<u8>::new()));
  let kept = notes.clone();
  std::thread::spawn(move || {
    let mut chunk = [0u8; 4096];
    while let Ok(n) = stderr.read(&mut chunk) {
      if n == 0 {
        break;
      }
      let mut kept = kept.lock().unwrap();
      kept.extend_from_slice(&chunk[..n]);
      let extra = kept.len().saturating_sub(MAX_STDERR);
      kept.drain(..extra);
    }
  });
  let running = workers.0.clone();
  std::thread::spawn(move || {
    for line in BufReader::new(stdout).split(b'\n') {
      let Ok(line) = line else { break };
      let _ = app.emit_to(MAIN_WINDOW, LINE_EVENT, json!({ "id": id, "line": String::from_utf8_lossy(&line).trim_end() }));
    }
    // Its output has ended, so it is ending; the lock is not held while waiting for anything else.
    let code = child.lock().unwrap().wait().ok().and_then(|status| status.code());
    running.lock().unwrap().remove(&id);
    let stderr = String::from_utf8_lossy(&notes.lock().unwrap()).trim().to_string();
    let _ = app.emit_to(MAIN_WINDOW, END_EVENT, json!({ "id": id, "code": code, "stderr": stderr }));
  });
  Ok(())
}

/// Hands a worker one line.
#[tauri::command]
pub fn worker_send(workers: State<'_, Workers>, id: String, line: String) -> Result<(), String> {
  let mut workers = workers.0.lock().unwrap();
  let worker = workers.get_mut(&id).ok_or("The worker process has ended")?;
  writeln!(worker.stdin, "{line}").and_then(|()| worker.stdin.flush()).map_err(|e| format!("The worker process does not listen: {e}"))
}

/// Ends a worker at once, with every process it started. Unknown ids are ended already.
#[tauri::command]
pub fn worker_stop(workers: State<'_, Workers>, id: String) {
  let worker = workers.0.lock().unwrap().remove(&id);
  if let Some(worker) = worker {
    // Closing the job kills the whole tree; without one the browser notices by itself that its host is gone.
    drop(worker.job);
    if let Ok(mut child) = worker.child.try_lock() {
      let _ = child.kill();
    }
  }
}
