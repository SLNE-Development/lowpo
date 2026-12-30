//! What files.run and the search over all models need from the disk beyond `batch_files.rs`: a journal that grows line
//! by line, backups, content hashes, a folder for temporary files and the app's own data files.

use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use crate::{file_locks, files};

/// Files that are copied for a backup or put back from one.
const COPY_EXTENSIONS: [&str; 10] = ["lowpo", "obj", "mtl", "glb", "gltf", "stl", "ply", "fbx", "usdz", "json"];

fn absolute(path: &str) -> Result<(), String> {
  if Path::new(path).is_absolute() { Ok(()) } else { Err(format!("\"{path}\" is not an absolute path")) }
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
  tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

pub fn append(path: &str, text: &str) -> Result<(), String> {
  absolute(path)?;
  if files::extension(path) != "jsonl" {
    return Err(format!("\"{path}\" must end in .jsonl"));
  }
  let failed = |e: std::io::Error| format!("Could not write \"{path}\": {e}");
  if let Some(folder) = Path::new(path).parent() {
    std::fs::create_dir_all(folder).map_err(failed)?;
  }
  let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).map_err(failed)?;
  // One write per call: lines of two processes never mix.
  file.write_all(text.as_bytes()).map_err(failed)
}

/// Adds text to the end of a .jsonl file (created if missing).
#[tauri::command]
pub async fn file_jobs_append(path: String, text: String) -> Result<(), String> {
  blocking(move || append(&path, &text)).await
}

/// The text of a .jsonl file, or None if there is none.
#[tauri::command]
pub async fn file_jobs_read(path: String) -> Result<Option<String>, String> {
  absolute(&path)?;
  if files::extension(&path) != "jsonl" {
    return Err(format!("\"{path}\" must end in .jsonl"));
  }
  match tokio::fs::read(&path).await {
    // A run that was killed may have left half a character behind.
    Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(format!("Could not read \"{path}\": {e}")),
  }
}

pub fn copy(from: &str, to: &str, agent: Option<&str>) -> Result<(), String> {
  absolute(from)?;
  absolute(to)?;
  if files::extension(from) != files::extension(to) || !COPY_EXTENSIONS.contains(&files::extension(to).as_str()) {
    return Err(format!("\"{to}\" is not a copy of a model file"));
  }
  file_locks::check(to, agent)?;
  let bytes = std::fs::read(from).map_err(|e| format!("Could not read \"{from}\": {e}"))?;
  files::write_bytes_blocking(Path::new(to), &bytes)
}

/// Copies a model file, creating folders.
#[tauri::command]
pub async fn file_jobs_copy(from: String, to: String, agent: Option<String>) -> Result<(), String> {
  blocking(move || copy(&from, &to, agent.as_deref())).await
}

/// 64 bit FNV-1a: tells changed files from unchanged ones, nothing more.
fn fnv(bytes: &[u8]) -> u64 {
  bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3))
}

/// A hash of a file's content.
#[tauri::command]
pub async fn file_jobs_hash(path: String) -> Result<String, String> {
  absolute(&path)?;
  blocking(move || std::fs::read(&path).map(|bytes| format!("{:016x}", fnv(&bytes))).map_err(|e| format!("Could not read \"{path}\": {e}"))).await
}

fn temp_root() -> PathBuf {
  std::env::temp_dir().join("lowpo-jobs")
}

/// A new folder for the temporary files of one job (absolute, forward slashes).
#[tauri::command]
pub async fn file_jobs_temp() -> Result<String, String> {
  blocking(|| {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    let folder = temp_root().join(format!("{:016x}", u64::from_le_bytes(bytes)));
    std::fs::create_dir_all(&folder).map_err(|e| format!("Could not create \"{}\": {e}", folder.display()))?;
    Ok(folder.to_string_lossy().replace('\\', "/"))
  })
  .await
}

pub fn remove_temp(path: &str) -> Result<(), String> {
  let folder = Path::new(path);
  // Only a folder `file_jobs_temp` made.
  let own = folder.parent() == Some(temp_root().as_path()) && folder.file_name().is_some_and(|name| name.len() == 16);
  if !own {
    return Err(format!("\"{path}\" is not a temporary folder of Lowpo"));
  }
  match std::fs::remove_dir_all(folder) {
    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("Could not remove \"{path}\": {e}")),
    _ => Ok(()),
  }
}

/// Removes a folder of `file_jobs_temp`.
#[tauri::command]
pub async fn file_jobs_remove_temp(path: String) -> Result<(), String> {
  blocking(move || remove_temp(&path)).await
}

/// The app's own file `name` in its data folder (absolute path, forward slashes); it need not exist.
#[tauri::command]
pub fn file_jobs_data_path(app: AppHandle, name: String) -> Result<String, String> {
  let plain = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) && !name.starts_with('.');
  if !plain {
    return Err(format!("\"{name}\" is not a plain file name"));
  }
  let folder = app.path().app_config_dir().map_err(|e| format!("Could not find the settings folder: {e}"))?;
  Ok(folder.join(name).to_string_lossy().replace('\\', "/"))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::testing::TempDir;

  #[test]
  fn journals_grow_and_backups_are_copies() {
    let dir = TempDir::new("file-jobs");
    let journal = dir.path("sub/run.jsonl");
    append(&journal, "{\"a\":1}\n").unwrap();
    append(&journal, "{\"a\":2}\n").unwrap();
    assert_eq!(std::fs::read_to_string(&journal).unwrap(), "{\"a\":1}\n{\"a\":2}\n");
    assert!(append(&dir.path("run.txt"), "x").is_err());
    assert!(append("run.jsonl", "x").is_err());

    let model = dir.file("a.lowpo", "model");
    copy(&model, &dir.path("backup/deep/a.lowpo"), None).unwrap();
    assert_eq!(std::fs::read_to_string(dir.path("backup/deep/a.lowpo")).unwrap(), "model");
    assert!(copy(&model, &dir.path("a.exe"), None).is_err());
  }

  #[test]
  fn only_own_temporary_folders_are_removed() {
    let dir = TempDir::new("file-jobs-temp");
    assert!(remove_temp(&dir.0.to_string_lossy()).is_err());
    assert!(dir.0.exists());
    assert_ne!(fnv(b"a"), fnv(b"b"));
    assert_eq!(fnv(b""), 0xcbf2_9ce4_8422_2325);
  }
}
