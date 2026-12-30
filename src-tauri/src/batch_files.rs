//! Finding model files for commands that work on many of them (`src/batch` in the frontend).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::{file_locks, files};

/// Most files one call lists.
const MAX_FILES: usize = 200_000;

#[derive(Debug, Clone, serde::Serialize, PartialEq)]
pub struct BatchFile {
  /// Absolute path with forward slashes.
  pub path: String,
  pub size: u64,
  /// Milliseconds since 1970.
  pub modified: u64,
}

fn slashes(path: &str) -> String {
  path.replace('\\', "/")
}

fn describe(path: &Path) -> Option<BatchFile> {
  let meta = std::fs::metadata(path).ok()?;
  if !meta.is_file() {
    return None;
  }
  let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
  Some(BatchFile { path: slashes(&path.to_string_lossy()), size: meta.len(), modified })
}

/// Whether `text` matches `pattern`: `*` and `?` stay within a folder, `**` crosses folders. Case does not matter.
fn glob(pattern: &[char], text: &[char]) -> bool {
  match pattern {
    [] => text.is_empty(),
    ['*', '*', '/', rest @ ..] => glob(rest, text) || (0..text.len()).any(|i| text[i] == '/' && glob(rest, &text[i + 1..])),
    ['*', '*', rest @ ..] => (0..=text.len()).any(|i| glob(rest, &text[i..])),
    ['*', rest @ ..] => {
      let end = text.iter().position(|c| *c == '/').unwrap_or(text.len());
      (0..=end).any(|i| glob(rest, &text[i..]))
    }
    ['?', rest @ ..] => matches!(text, [c, tail @ ..] if *c != '/' && glob(rest, tail)),
    [c, rest @ ..] => matches!(text, [d, tail @ ..] if c == d && glob(rest, tail)),
  }
}

/// Calls `found` for every file below `folder`. Links to folders are not followed, so a loop cannot trap it.
fn walk(folder: &Path, found: &mut dyn FnMut(&Path) -> Result<(), String>) -> Result<(), String> {
  let entries = std::fs::read_dir(folder).map_err(|e| format!("Could not read the folder \"{}\": {e}", folder.display()))?;
  for entry in entries.flatten() {
    let Ok(kind) = entry.file_type() else { continue };
    let path = entry.path();
    if kind.is_dir() {
      // A folder that cannot be read below the given one is left out.
      let _ = std::fs::read_dir(&path).map(|_| walk(&path, found)).unwrap_or(Ok(()));
    } else {
      found(&path)?;
    }
  }
  Ok(())
}

pub fn list_files(patterns: &[String], extensions: &[String]) -> Result<Vec<BatchFile>, String> {
  let mut files = BTreeMap::new();
  for given in patterns {
    let pattern = slashes(given);
    if !Path::new(&pattern).is_absolute() {
      return Err(format!("\"{given}\" is not an absolute path"));
    }
    let mut add = |path: &Path| -> Result<(), String> {
      if let Some(file) = describe(path) {
        files.insert(file.path.clone(), file);
      }
      if files.len() > MAX_FILES { Err(format!("More than {MAX_FILES} files match")) } else { Ok(()) }
    };
    let wanted = |path: &Path| path.extension().is_some_and(|e| extensions.iter().any(|x| e.eq_ignore_ascii_case(x)));
    if !pattern.contains(['*', '?']) {
      let path = Path::new(&pattern);
      if path.is_dir() {
        walk(path, &mut |p| if wanted(p) { add(p) } else { Ok(()) })?;
      } else if path.is_file() {
        add(path)?;
      } else {
        return Err(format!("\"{given}\" does not exist"));
      }
      continue;
    }
    // Search from the deepest folder without a wildcard.
    let first = pattern.find(['*', '?']).unwrap_or(0);
    let root = &pattern[..pattern[..first].rfind('/').map_or(0, |i| i + 1)];
    if !Path::new(root).is_dir() {
      return Err(format!("The folder \"{root}\" does not exist"));
    }
    let lower: Vec<char> = pattern.to_lowercase().chars().collect();
    walk(Path::new(root), &mut |p| {
      let text: Vec<char> = slashes(&p.to_string_lossy()).to_lowercase().chars().collect();
      if wanted(p) && glob(&lower, &text) { add(p) } else { Ok(()) }
    })?;
  }
  Ok(files.into_values().collect())
}

/// Files that paths, folders and wildcard patterns name (see `BatchFileService.list`).
#[tauri::command]
pub async fn batch_list_files(patterns: Vec<String>, extensions: Vec<String>) -> Result<Vec<BatchFile>, String> {
  tauri::async_runtime::spawn_blocking(move || list_files(&patterns, &extensions)).await.map_err(|e| e.to_string())?
}

/// Size and time of a file, or null if there is none.
#[tauri::command]
pub async fn batch_stat(path: String) -> Option<BatchFile> {
  tauri::async_runtime::spawn_blocking(move || describe(Path::new(&path))).await.ok().flatten()
}

#[tauri::command]
pub async fn batch_folder_exists(path: String) -> bool {
  tauri::async_runtime::spawn_blocking(move || Path::new(&path).is_absolute() && Path::new(&path).is_dir()).await.unwrap_or(false)
}

/// What commands over many files read and write as text, and as bytes. Never programs or scripts: the paths come from
/// AI clients.
const TEXT_EXTENSIONS: [&str; 10] = ["lowpo", "json", "obj", "mtl", "gltf", "svg", "csv", "tsv", "md", "py"];
const TEXT_WRITE_EXTENSIONS: [&str; 8] = ["lowpo", "json", "obj", "mtl", "gltf", "csv", "tsv", "md"];
const BYTES_EXTENSIONS: [&str; 12] = ["lowpo", "mtl", "glb", "gltf", "obj", "stl", "ply", "fbx", "png", "jpg", "jpeg", "webp"];
/// `bak`: the copy of a model file from before its repair.
const BYTES_WRITE_EXTENSIONS: [&str; 11] = ["bak", "glb", "stl", "ply", "fbx", "usdz", "png", "jpg", "jpeg", "webp", "gif"];

fn require(path: &str, allowed: &[&str]) -> Result<(), String> {
  if !Path::new(path).is_absolute() {
    return Err(format!("\"{path}\" is not an absolute path"));
  }
  if allowed.contains(&files::extension(path).as_str()) {
    return Ok(());
  }
  Err(format!("\"{path}\" must end in .{}", allowed.join(", .")))
}

#[tauri::command]
pub async fn batch_read_text(path: String) -> Result<String, String> {
  require(&path, &TEXT_EXTENSIONS)?;
  let bytes = tokio::fs::read(&path).await.map_err(|e| format!("Could not read \"{path}\": {e}"))?;
  files::decode_text(&bytes).map_err(|e| format!("Could not read \"{path}\": {e}"))
}

/// The content of a file as raw bytes (an `ArrayBuffer` in the webview, without the detour over base64).
#[tauri::command]
pub async fn batch_read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
  require(&path, &BYTES_EXTENSIONS)?;
  Ok(tauri::ipc::Response::new(files::read_bytes_limited(&path).await?))
}

/// Refuses a file another agent has locked, or one that is not as old as it was when it was read (`expected`:
/// milliseconds since 1970, 0 for a file that did not exist).
fn writable(path: &str, agent: Option<&str>, expected: Option<u64>) -> Result<(), String> {
  file_locks::check(path, agent)?;
  let Some(expected) = expected else { return Ok(()) };
  match describe(Path::new(path)) {
    Some(now) if now.modified != expected => Err(format!(
      "\"{path}\" was changed on disk by somebody else since it was read. Nothing was written; read it again, or pass overwrite: true where the tool has it."
    )),
    None if expected != 0 => Err(format!("\"{path}\" was deleted or moved since it was read. Nothing was written.")),
    _ => Ok(()),
  }
}

#[tauri::command]
pub async fn batch_write_text(path: String, contents: String, agent: Option<String>, expected: Option<u64>) -> Result<(), String> {
  require(&path, &TEXT_WRITE_EXTENSIONS)?;
  writable(&path, agent.as_deref(), expected)?;
  if files::extension(&path) == "lowpo" {
    return files::write_bytes(&path, &files::encode_project(&contents)).await;
  }
  files::write_bytes(&path, contents.as_bytes()).await
}

#[tauri::command]
pub async fn batch_write_bytes(path: String, base64: String, agent: Option<String>) -> Result<(), String> {
  require(&path, &BYTES_WRITE_EXTENSIONS)?;
  writable(&path, agent.as_deref(), None)?;
  files::write_bytes(&path, &files::decode_base64(&base64)?).await
}

#[cfg(test)]
mod tests {
  use super::*;

  fn matches(pattern: &str, text: &str) -> bool {
    glob(&pattern.chars().collect::<Vec<_>>(), &text.chars().collect::<Vec<_>>())
  }

  #[test]
  fn wildcards() {
    assert!(matches("/a/*.obj", "/a/x.obj"));
    assert!(!matches("/a/*.obj", "/a/b/x.obj"));
    assert!(matches("/a/**/*.obj", "/a/x.obj"));
    assert!(matches("/a/**/*.obj", "/a/b/c/x.obj"));
    assert!(matches("/a/sea_?.obj", "/a/sea_1.obj"));
    assert!(!matches("/a/sea_?.obj", "/a/sea_.obj"));
    assert!(matches("/a/**", "/a/b/c"));
  }

  #[test]
  fn a_file_somebody_else_changed_is_not_written() {
    let dir = crate::testing::TempDir::new("batch-expected");
    let path = dir.file("a.lowpo", "x");
    let time = describe(Path::new(&path)).unwrap().modified;
    writable(&path, None, None).unwrap();
    writable(&path, None, Some(time)).unwrap();
    assert!(writable(&path, None, Some(time - 1)).unwrap_err().contains("changed on disk"));
    // Written although it was not there when the work began.
    assert!(writable(&path, None, Some(0)).is_err());
    writable(&dir.path("new.lowpo"), None, Some(0)).unwrap();
    assert!(writable(&dir.path("gone.lowpo"), None, Some(time)).is_err());
  }

  #[test]
  fn lists_folders_files_and_patterns() {
    let dir = std::env::temp_dir().join(format!("lowpo-batch-files-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("sub")).unwrap();
    for name in ["a.obj", "b.LOWPO", "c.txt", "sub/d.obj"] {
      std::fs::write(dir.join(name), "x").unwrap();
    }
    let root = slashes(&dir.to_string_lossy());
    let ext = ["obj".to_string(), "lowpo".to_string()];
    let names = |patterns: &[String]| -> Vec<String> {
      list_files(patterns, &ext).unwrap().into_iter().map(|f| f.path[root.len() + 1..].to_string()).collect()
    };
    assert_eq!(names(std::slice::from_ref(&root)), ["a.obj", "b.LOWPO", "sub/d.obj"]);
    assert_eq!(names(&[format!("{root}/*.obj"), format!("{root}/a.obj")]), ["a.obj"]);
    // A file named outright counts whatever its extension is.
    assert_eq!(names(&[format!("{root}/c.txt")]), ["c.txt"]);
    assert!(list_files(&[format!("{root}/none.obj")], &ext).is_err());
    assert!(list_files(&["relative/*.obj".into()], &ext).is_err());
    std::fs::remove_dir_all(&dir).unwrap();
  }
}
