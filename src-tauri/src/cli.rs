//! The command line: `lowpo check models/ --max-findings 5`. A verb as the first argument starts an instance of its
//! own next to a running editor: a hidden window with the page `cli.html` (src/cli), which runs one command and hands
//! the result back. It shares neither the single-instance channel, the MCP server, the updater nor the browser data
//! (preferences, layout, recent files) with the editor.

use std::fs::File;
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Serialize;
use tauri::{App, AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::bridge::MAIN_WINDOW;
use crate::python_package;

/// The work was done and found nothing wrong.
#[cfg(test)]
pub const OK: i32 = 0;
/// Findings, or the work failed.
pub const FAILED: i32 = 1;
/// The command line itself is wrong.
pub const USAGE: i32 = 2;
/// The page died (out of memory, a crashed graphics driver).
pub const CRASHED: i32 = 3;

/// Verbs the page carries out. `work` is internal: a worker process of files.run (`workers.rs`).
const PAGE_VERBS: [&str; 10] = ["check", "fix", "export", "render", "lod", "run", "call", "commands", "describe", "work"];
/// How long the page may take to come up.
const START_LIMIT: Duration = Duration::from_secs(120);
/// Most instances at once (each has a browser data folder of its own).
const MAX_SLOTS: usize = 64;

const HELP: &str = "Lowpo on the command line. Runs next to an open editor, without a window.

  lowpo-cli check  <files...>   check models (model.check)
  lowpo-cli fix    <files...>   repair models (model.fix); writes only with --no-dry-run
  lowpo-cli export <files...>   export models, only changed ones (files.export)
  lowpo-cli render <files...>   contact sheet of models (image.contact_sheet)
  lowpo-cli lod    <files...>   simplified versions (lod.generate)
  lowpo-cli run    <files...>   a script or commands on every file (files.run)
  lowpo-cli call   <command>    any command of the editor, e.g. files.search
  lowpo-cli commands [text]     list the commands
  lowpo-cli describe <command>  description and parameters of a command
  lowpo-cli python <folder>     write the Python package \"lowpo\" into a folder
  lowpo-cli help | version

Files are files, folders or patterns (* ? **), relative to the current folder.
Parameters of the command are options: --max-findings 5 is maxFindings: 5. A repeated option is a list, --no-x is
x: false. --json '{...}' gives parameters as JSON, --json @file.json from a file, --json - from standard input.
Relative paths work in parameters that name files, and anywhere when they start with ./ or ../

  --document <file>   call: run the command on this model file
  --save [file]       call: write the changed model back, or to another file
  --agent <name>      who works (file locks); also the environment variable LOWPO_AGENT
  --images <folder>   where pictures of the result go (default: the current folder)
  --timeout <seconds> give up after this time
  --pretty            indented JSON
  --quiet             no progress on standard error

The result is JSON on standard output, progress goes to standard error.
Exit code: 0 done and nothing found, 1 findings or errors, 2 wrong usage, 3 the instance crashed.
In a shell use lowpo-cli: it waits for the end and passes the output on. Programs can also start lowpo itself.";

/// A command line for the page.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Invocation {
  pub verb: String,
  pub args: Vec<String>,
  /// The current folder of the shell, for relative paths.
  pub cwd: String,
  pub agent: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum Start {
  /// No verb: the editor.
  Editor,
  Page(Invocation),
  /// Answered without a page: text for standard output (or standard error, with a code above 0) and the exit code.
  Answer(String, i32),
}

/// What the arguments (without the program) ask for. `strict`: started through `lowpo-cli`, which never opens the editor.
pub fn parse(args: &[String], cwd: &str, strict: bool) -> Start {
  let Some(first) = args.first() else { return Start::Editor };
  match first.as_str() {
    "help" | "--help" | "-h" => return Start::Answer(HELP.into(), 0),
    "version" | "--version" | "-V" => return Start::Answer(env!("CARGO_PKG_VERSION").into(), 0),
    "python" => {
      let [_, folder] = args else { return Start::Answer("Usage: lowpo-cli python <folder>".into(), USAGE) };
      return match python_package::write_to(&Path::new(cwd).join(folder)) {
        Ok(path) => Start::Answer(path.to_string_lossy().into_owned(), 0),
        Err(e) => Start::Answer(format!("Could not write the Python package: {e}"), FAILED),
      };
    }
    _ => {}
  }
  if !PAGE_VERBS.contains(&first.as_str()) {
    if strict {
      return Start::Answer(format!("Unknown verb \"{first}\". See: lowpo-cli help"), USAGE);
    }
    return Start::Editor;
  }
  let agent = std::env::var("LOWPO_AGENT").ok().filter(|name| !name.trim().is_empty());
  Start::Page(Invocation { verb: first.clone(), args: args[1..].to_vec(), cwd: cwd.into(), agent })
}

/// Makes standard output usable for a window program that a console started directly: without handles of its own it
/// writes to the console of its parent. Redirected output (a file, a pipe) is inherited and stays as it is.
#[cfg(windows)]
fn attach_console() {
  use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE};
  use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING};
  use windows_sys::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle};
  // SAFETY: plain Win32 calls with valid arguments; the console handle stays open for the life of the process.
  unsafe {
    let missing = |which| {
      let handle = GetStdHandle(which);
      handle.is_null() || handle == INVALID_HANDLE_VALUE
    };
    let wanted: Vec<u32> = [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].into_iter().filter(|which| missing(*which)).collect();
    if wanted.is_empty() || AttachConsole(ATTACH_PARENT_PROCESS) == 0 {
      return;
    }
    let name: Vec<u16> = "CONOUT$\0".encode_utf16().collect();
    for which in wanted.into_iter().filter(|which| missing(*which)) {
      let console =
        CreateFileW(name.as_ptr(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
      if console != INVALID_HANDLE_VALUE {
        SetStdHandle(which, console);
      }
    }
  }
}

#[cfg(not(windows))]
fn attach_console() {}

/// Reads the arguments of this process. Ends it for everything that needs no page; None starts the editor.
pub fn invocation() -> Option<Invocation> {
  let args: Vec<String> = std::env::args().skip(1).collect();
  let strict = std::env::var_os("LOWPO_CLI").is_some();
  let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
  match parse(&args, &cwd, strict) {
    Start::Editor => None,
    Start::Page(call) => {
      attach_console();
      Some(call)
    }
    Start::Answer(text, code) => {
      attach_console();
      if code == 0 { out(&text) } else { err(&text) }
      std::process::exit(code);
    }
  }
}

// A closed pipe (`| head`) is no reason to panic, unlike with println!.
fn out(text: &str) {
  let mut stdout = std::io::stdout().lock();
  let _ = writeln!(stdout, "{text}").and_then(|()| stdout.flush());
}

fn err(text: &str) {
  let _ = writeln!(std::io::stderr().lock(), "{text}");
}

/// The browser data folder of this instance: the first one no other instance uses. The caches in it make the next start
/// faster; nothing else is kept there.
struct Slot {
  folder: PathBuf,
  /// Locked while the process lives.
  _guard: File,
}

impl Slot {
  fn take(root: &Path) -> Result<Self, String> {
    std::fs::create_dir_all(root).map_err(|e| format!("Could not create \"{}\": {e}", root.display()))?;
    for i in 0..MAX_SLOTS {
      let folder = root.join(i.to_string());
      let Ok(guard) = File::options().create(true).truncate(false).write(true).open(root.join(format!("{i}.lock"))) else { continue };
      if guard.try_lock().is_err() {
        continue;
      }
      // The browser of an instance that has just ended may still be closing: it holds this file until it is gone.
      let browser = folder.join("EBWebView").join("lockfile");
      if browser.exists() && std::fs::remove_file(&browser).is_err() {
        continue;
      }
      return Ok(Self { folder, _guard: guard });
    }
    Err(format!("{MAX_SLOTS} instances are running already"))
  }
}

pub struct CliState {
  call: Invocation,
  asked: AtomicBool,
  _slot: Mutex<Slot>,
}

/// The browser would slow a page nobody sees down to one timer per second, or stop drawing it.
#[cfg(windows)]
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling \
  --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

/// Creates the hidden window. The rest of the app's state is set up by the caller.
pub fn setup(app: &mut App, call: Invocation) -> Result<(), Box<dyn std::error::Error>> {
  #[cfg(target_os = "macos")]
  app.set_activation_policy(tauri::ActivationPolicy::Accessory);
  let slot = Slot::take(&app.path().app_local_data_dir()?.join("cli"))?;
  let folder = slot.folder.clone();
  app.manage(CliState { call, asked: AtomicBool::new(false), _slot: Mutex::new(slot) });
  let window = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("cli.html".into()))
    .title("Lowpo")
    .inner_size(1280.0, 960.0)
    .visible(false)
    .focused(false)
    .skip_taskbar(true)
    .data_directory(folder);
  #[cfg(windows)]
  let window = window.additional_browser_args(BROWSER_ARGS);
  let window = window.build()?;
  watch_crashes(&window)?;
  let handle = app.handle().clone();
  std::thread::spawn(move || {
    std::thread::sleep(START_LIMIT);
    if !handle.state::<CliState>().asked.load(Ordering::Relaxed) {
      end(&handle, CRASHED, Some("The page did not start"));
    }
  });
  Ok(())
}

/// Ends the process when the page's process dies: nothing would answer any more.
#[cfg(windows)]
fn watch_crashes(window: &tauri::WebviewWindow) -> tauri::Result<()> {
  use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
  };
  let app = window.app_handle().clone();
  window.with_webview(move |webview| {
    let handler = webview2_com::ProcessFailedEventHandler::create(Box::new(move |_, args| {
      let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
      if let Some(args) = args {
        // SAFETY: writes the kind into a local value.
        unsafe { args.ProcessFailedKind(&mut kind)? };
      }
      if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
        end(&app, CRASHED, Some("The page crashed (often: out of memory)"));
      }
      Ok(())
    }));
    let mut token = 0;
    // SAFETY: called on the thread of the webview with a live controller.
    let added = unsafe { webview.controller().CoreWebView2().and_then(|core| core.add_ProcessFailed(&handler, &mut token)) };
    if let Err(e) = added {
      log::warn!("Crashes of the page will not be noticed: {e}");
    }
  })
}

#[cfg(not(windows))]
fn watch_crashes(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
  Ok(())
}

fn end(app: &AppHandle, code: i32, message: Option<&str>) {
  if let Some(message) = message {
    err(&format!("lowpo: {message}"));
  }
  app.cleanup_before_exit();
  std::process::exit(code);
}

/// The command line of this instance; the page asks once it is up. Fails in the editor.
#[tauri::command]
pub fn cli_request(app: AppHandle) -> Result<Invocation, String> {
  let state = app.try_state::<CliState>().ok_or("This is not a command line instance")?;
  state.asked.store(true, Ordering::Relaxed);
  Ok(state.call.clone())
}

/// A line on standard error (progress).
#[tauri::command]
pub fn cli_note(_state: State<'_, CliState>, text: String) {
  err(&text);
}

/// A line on standard output.
#[tauri::command]
pub async fn cli_print(_state: State<'_, CliState>, text: String) -> Result<(), String> {
  out(&text);
  Ok(())
}

/// The next line of standard input without its line break; None at the end.
#[tauri::command]
pub async fn cli_next_line(_state: State<'_, CliState>) -> Result<Option<String>, String> {
  let read = || -> std::io::Result<Option<String>> {
    let mut bytes = Vec::new();
    std::io::stdin().lock().read_until(b'\n', &mut bytes)?;
    Ok((!bytes.is_empty()).then(|| String::from_utf8_lossy(&bytes).trim_end_matches(['\n', '\r']).to_string()))
  };
  tauri::async_runtime::spawn_blocking(read).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

/// All of standard input.
#[tauri::command]
pub async fn cli_stdin(_state: State<'_, CliState>) -> Result<String, String> {
  let read = || {
    let mut text = String::new();
    std::io::stdin().lock().read_to_string(&mut text).map(|_| text)
  };
  tauri::async_runtime::spawn_blocking(read).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cli_exit(app: AppHandle, _state: State<'_, CliState>, code: i32) {
  end(&app, code, None);
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::testing::TempDir;

  fn parsed(args: &[&str], strict: bool) -> Start {
    parse(&args.iter().map(|a| a.to_string()).collect::<Vec<_>>(), "/work", strict)
  }

  #[test]
  fn only_verbs_start_an_instance_without_a_window() {
    assert_eq!(parsed(&[], false), Start::Editor);
    assert_eq!(parsed(&["chair.lowpo"], false), Start::Editor);
    let Start::Page(call) = parsed(&["check", "models", "--max", "5"], false) else { panic!() };
    assert_eq!((call.verb.as_str(), call.cwd.as_str()), ("check", "/work"));
    assert_eq!(call.args, ["models", "--max", "5"]);
    assert!(matches!(parsed(&["--help"], false), Start::Answer(_, OK)));
    // Through lowpo-cli a typo is an error, never an editor window.
    assert!(matches!(parsed(&["chek"], true), Start::Answer(_, USAGE)));
    assert!(matches!(parsed(&["python"], false), Start::Answer(_, USAGE)));
  }

  #[test]
  fn instances_at_the_same_time_use_different_folders() {
    let dir = TempDir::new("cli-slots");
    let first = Slot::take(&dir.0).unwrap();
    let second = Slot::take(&dir.0).unwrap();
    assert_ne!(first.folder, second.folder);
    let freed = first.folder.clone();
    drop(first);
    assert_eq!(Slot::take(&dir.0).unwrap().folder, freed);
  }
}
