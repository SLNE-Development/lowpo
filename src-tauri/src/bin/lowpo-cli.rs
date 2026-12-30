//! `lowpo-cli`: the command line of Lowpo as a console program. The app itself is a window program on Windows, so a
//! shell neither waits for it nor shows its output. This one starts the app next to it with the same arguments, passes
//! its output on and ends with its exit code. Stopping it (Ctrl+C) stops the app as well.

#[path = "../process_job.rs"]
mod process_job;

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

/// How long output is still passed on after the app has ended.
const DRAIN: Duration = Duration::from_secs(5);

fn pass_on(mut from: impl Read + Send + 'static, mut to: impl Write + Send + 'static, done: mpsc::Sender<()>) {
  std::thread::spawn(move || {
    let mut chunk = [0u8; 16 * 1024];
    while let Ok(n) = from.read(&mut chunk) {
      if n == 0 || to.write_all(&chunk[..n]).is_err() || to.flush().is_err() {
        break;
      }
    }
    let _ = done.send(());
  });
}

fn run() -> Result<i32, String> {
  let me = std::env::current_exe().map_err(|e| format!("Could not find the folder of this program: {e}"))?;
  let app = me.with_file_name(if cfg!(windows) { "lowpo.exe" } else { "lowpo" });
  let mut args: Vec<_> = std::env::args_os().skip(1).collect();
  // Without a verb the app would open its window.
  if args.is_empty() {
    args.push("help".into());
  }
  let mut child = Command::new(&app)
    .args(&args)
    .env("LOWPO_CLI", "1")
    .stdin(Stdio::inherit())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .map_err(|e| format!("Could not start \"{}\": {e}", app.display()))?;
  // Kept until the end: closing it ends whatever is left of the app.
  let _job = process_job::ProcessJob::around(&child, None);
  let (sender, finished) = mpsc::channel();
  pass_on(child.stdout.take().ok_or("no stdout")?, std::io::stdout(), sender.clone());
  pass_on(child.stderr.take().ok_or("no stderr")?, std::io::stderr(), sender);
  let status = child.wait().map_err(|e| e.to_string())?;
  for _ in 0..2 {
    let _ = finished.recv_timeout(DRAIN);
  }
  Ok(status.code().unwrap_or(1))
}

fn main() {
  let code = run().unwrap_or_else(|message| {
    eprintln!("lowpo: {message}");
    1
  });
  std::process::exit(code);
}
