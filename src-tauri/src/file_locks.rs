//! Locks on files, by name and with an end: an agent that works on a model takes the file, and every Lowpo process
//! (the editor, other windows, the command line) refuses to write it for anybody else until it is given back or the
//! time is over. The list lives in the settings folder; an operating system lock guards every change of it.

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::files;

/// Longest and usual time a lock holds, in minutes.
pub const MAX_MINUTES: f64 = 24.0 * 60.0;
const MAX_NAME: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FileLock {
  /// Absolute path with forward slashes, as it was given.
  pub path: String,
  /// Who holds it.
  pub agent: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub note: Option<String>,
  /// Milliseconds since 1970.
  pub since: u64,
  pub expires: u64,
}

pub struct Locks {
  list: PathBuf,
  guard: PathBuf,
}

fn now() -> u64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// One spelling per file: absolute, forward slashes, and lower case where the system does not tell case apart.
fn key(path: &str) -> String {
  let absolute = std::path::absolute(path).map_or_else(|_| path.to_string(), |p| p.to_string_lossy().into_owned());
  let slashes = absolute.replace('\\', "/");
  if cfg!(any(windows, target_os = "macos")) { slashes.to_lowercase() } else { slashes }
}

fn held(lock: &FileLock) -> String {
  let minutes = lock.expires.saturating_sub(now()).div_ceil(60_000);
  let note = lock.note.as_deref().map(|note| format!(", \"{note}\"")).unwrap_or_default();
  format!("\"{}\" is locked by \"{}\"{note} for another {minutes} min", lock.path, lock.agent)
}

impl Locks {
  pub fn new(folder: &Path) -> Self {
    Self { list: folder.join("file-locks.json"), guard: folder.join("file-locks.guard") }
  }

  /// Runs `change` on the locks that still hold, alone among all processes, and stores what it leaves.
  fn with<T>(&self, change: impl FnOnce(&mut Vec<FileLock>) -> Result<T, String>) -> Result<T, String> {
    let problem = |e: std::io::Error| format!("Could not use the list of file locks: {e}");
    if let Some(folder) = self.guard.parent() {
      std::fs::create_dir_all(folder).map_err(problem)?;
    }
    let guard: File = OpenOptions::new().create(true).truncate(false).write(true).open(&self.guard).map_err(problem)?;
    guard.lock().map_err(problem)?;
    let before = self.read();
    let mut locks = before.clone();
    let time = now();
    locks.retain(|lock| lock.expires > time);
    let result = change(&mut locks);
    if result.is_ok() && locks != before {
      let text = serde_json::to_string_pretty(&locks).map_err(|e| e.to_string())?;
      files::write_bytes_blocking(&self.list, text.as_bytes())?;
    }
    result
  }

  /// A damaged list counts as empty: locks are a courtesy between agents, they must never keep anyone from working.
  fn read(&self) -> Vec<FileLock> {
    std::fs::read(&self.list).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
  }

  /// Takes all of `paths` for `agent`, or none. A file the agent holds already gets the new time.
  pub fn take(&self, paths: &[String], agent: &str, note: Option<&str>, minutes: f64) -> Result<Vec<FileLock>, String> {
    let agent = agent.trim();
    if agent.is_empty() || agent.chars().count() > MAX_NAME {
      return Err(format!("The name of a lock must have 1 to {MAX_NAME} characters"));
    }
    if !(minutes > 0.0 && minutes <= MAX_MINUTES) {
      return Err(format!("A lock holds for more than 0 and at most {MAX_MINUTES} minutes"));
    }
    if let Some(path) = paths.iter().find(|path| !Path::new(path).is_absolute()) {
      return Err(format!("\"{path}\" is not an absolute path"));
    }
    self.with(|locks| {
      let keys: Vec<String> = paths.iter().map(|path| key(path)).collect();
      let foreign: Vec<String> = locks.iter().filter(|lock| lock.agent != agent && keys.contains(&key(&lock.path))).map(held).collect();
      if !foreign.is_empty() {
        let more = if foreign.len() > 5 { format!(" (and {} more)", foreign.len() - 5) } else { String::new() };
        return Err(format!("Nothing was locked: {}{more}", foreign[..foreign.len().min(5)].join("; ")));
      }
      let since = now();
      let mut taken = Vec::new();
      for (path, key_of_path) in paths.iter().zip(&keys) {
        let earlier = locks.iter().position(|lock| key(&lock.path) == *key_of_path).map(|i| locks.remove(i));
        let lock = FileLock {
          path: path.replace('\\', "/"),
          agent: agent.to_string(),
          note: note.map(str::to_string).or_else(|| earlier.as_ref().and_then(|lock| lock.note.clone())),
          since: earlier.map_or(since, |lock| lock.since),
          expires: since + (minutes * 60_000.0) as u64,
        };
        locks.push(lock.clone());
        taken.push(lock);
      }
      Ok(taken)
    })
  }

  /// Gives files back: `paths`, or all of `agent` without them. Locks of others stay (an error) unless `force`.
  pub fn release(&self, paths: Option<&[String]>, agent: Option<&str>, force: bool) -> Result<Vec<FileLock>, String> {
    self.with(|locks| {
      let keys: Option<Vec<String>> = paths.map(|paths| paths.iter().map(|path| key(path)).collect());
      let named = |lock: &FileLock| match &keys {
        Some(keys) => keys.contains(&key(&lock.path)),
        None => agent == Some(lock.agent.as_str()),
      };
      if !force && let Some(other) = locks.iter().find(|lock| named(lock) && agent != Some(lock.agent.as_str())) {
        return Err(format!("Nothing was unlocked: {}. Only its holder gives it back, or anybody with force: true.", held(other)));
      }
      Ok(locks.extract_if(.., |lock| named(lock)).collect())
    })
  }

  /// The locks that hold now.
  pub fn list(&self) -> Vec<FileLock> {
    let time = now();
    self.read().into_iter().filter(|lock| lock.expires > time).collect()
  }

  /// An error if somebody else than `agent` holds `path`.
  pub fn check(&self, path: &str, agent: Option<&str>) -> Result<(), String> {
    let locks = self.list();
    if locks.is_empty() {
      return Ok(());
    }
    let wanted = key(path);
    match locks.iter().find(|lock| agent != Some(lock.agent.as_str()) && key(&lock.path) == wanted) {
      Some(lock) => Err(format!(
        "Nothing was written: {}. Wait, or write another file; whoever holds the lock passes its name as \"agent\" (see file_locks).",
        held(lock)
      )),
      None => Ok(()),
    }
  }
}

static LOCKS: OnceLock<Locks> = OnceLock::new();

/// Called once at startup with the settings folder.
pub fn init(folder: &Path) {
  let _ = LOCKS.set(Locks::new(folder));
}

fn locks() -> Result<&'static Locks, String> {
  LOCKS.get().ok_or_else(|| "File locks are not set up".to_string())
}

/// `Locks::check` with the list of this installation; without one (tests) nothing is locked.
pub fn check(path: &str, agent: Option<&str>) -> Result<(), String> {
  LOCKS.get().map_or(Ok(()), |locks| locks.check(path, agent))
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
  tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn file_locks_take(paths: Vec<String>, agent: String, note: Option<String>, minutes: f64) -> Result<Vec<FileLock>, String> {
  blocking(move || locks()?.take(&paths, &agent, note.as_deref(), minutes)).await
}

#[tauri::command]
pub async fn file_locks_release(paths: Option<Vec<String>>, agent: Option<String>, force: bool) -> Result<Vec<FileLock>, String> {
  blocking(move || locks()?.release(paths.as_deref(), agent.as_deref(), force)).await
}

#[tauri::command]
pub async fn file_locks_list() -> Result<Vec<FileLock>, String> {
  blocking(|| Ok(locks()?.list())).await
}

/// An error if somebody else than `agent` holds one of `paths`.
#[tauri::command]
pub async fn file_locks_check(paths: Vec<String>, agent: Option<String>) -> Result<(), String> {
  blocking(move || paths.iter().try_for_each(|path| check(path, agent.as_deref()))).await
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::testing::TempDir;

  #[test]
  fn a_lock_keeps_others_out_until_it_is_given_back() {
    let dir = TempDir::new("locks");
    let locks = Locks::new(&dir.0);
    let (door, wall) = (dir.path("door.lowpo"), dir.path("wall.lowpo"));
    locks.take(&[door.clone()], "ada", Some("hinges"), 10.0).unwrap();
    // Another process sees the same list.
    let other = Locks::new(&dir.0);
    let refused = other.check(&door, Some("bob")).unwrap_err();
    assert!(refused.contains("ada") && refused.contains("hinges"), "{refused}");
    assert!(other.check(&door, None).is_err());
    other.check(&door, Some("ada")).unwrap();
    other.check(&wall, Some("bob")).unwrap();
    // All or nothing.
    assert!(other.take(&[wall.clone(), door.clone()], "bob", None, 1.0).is_err());
    assert_eq!(other.list().len(), 1);
    // Taken again by its holder: a new time, the note stays.
    let again = locks.take(&[door.clone()], "ada", None, 60.0).unwrap();
    assert_eq!(again[0].note.as_deref(), Some("hinges"));
    assert_eq!(locks.list().len(), 1);
    assert!(other.release(Some(&[door.clone()]), Some("bob"), false).is_err());
    assert_eq!(other.release(Some(&[door.clone()]), Some("bob"), true).unwrap().len(), 1);
    other.check(&door, Some("bob")).unwrap();
  }

  #[test]
  fn locks_end_by_themselves_and_spellings_are_one_file() {
    let dir = TempDir::new("locks-end");
    let locks = Locks::new(&dir.0);
    let door = dir.path("door.lowpo");
    locks.take(&[door.clone()], "ada", None, 0.0005).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(60));
    locks.check(&door, Some("bob")).unwrap();
    assert!(locks.list().is_empty());
    locks.take(&[format!("{}/sub/../door.lowpo", dir.0.to_string_lossy().replace('\\', "/"))], "ada", None, 5.0).unwrap();
    // `..` is resolved by the system's own rules, which differ: only Windows does it by name.
    if cfg!(windows) {
      assert!(locks.check(&door.to_uppercase(), None).is_err());
    }
    assert_eq!(locks.release(None, Some("ada"), false).unwrap().len(), 1);
    assert!(locks.take(&["door.lowpo".into()], "ada", None, 5.0).is_err());
    assert!(locks.take(&[door], " ", None, 5.0).is_err());
  }

  #[test]
  fn many_takers_at_once_leave_one_holder() {
    let dir = TempDir::new("locks-race");
    let door = dir.path("door.lowpo");
    let folder = dir.0.clone();
    let threads: Vec<_> = (0..8)
      .map(|i| {
        let (folder, door) = (folder.clone(), door.clone());
        std::thread::spawn(move || Locks::new(&folder).take(&[door], &format!("agent {i}"), None, 5.0).is_ok())
      })
      .collect();
    let winners = threads.into_iter().filter(|_| true).map(|t| t.join().unwrap()).filter(|won| *won).count();
    assert_eq!(winners, 1);
    assert_eq!(Locks::new(&dir.0).list().len(), 1);
  }
}
