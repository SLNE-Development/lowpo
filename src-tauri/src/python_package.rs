//! The Python package `lowpo` (python/lowpo in the repository), built into the program: scripts the editor runs find it,
//! and `lowpo-cli python <folder>` hands it out for programs of their own.

use std::io;
use std::path::{Path, PathBuf};

const FILES: [(&str, &str); 6] = [
  ("__init__.py", include_str!("../../python/lowpo/__init__.py")),
  ("check.py", include_str!("../../python/lowpo/check.py")),
  ("cli.py", include_str!("../../python/lowpo/cli.py")),
  ("editor.py", include_str!("../../python/lowpo/editor.py")),
  ("mesh.py", include_str!("../../python/lowpo/mesh.py")),
  ("project.py", include_str!("../../python/lowpo/project.py")),
];

/// Writes the package into `folder` (created if missing) and returns the path of the package.
pub fn write_to(folder: &Path) -> io::Result<PathBuf> {
  let package = folder.join("lowpo");
  std::fs::create_dir_all(&package)?;
  for (name, text) in FILES {
    std::fs::write(package.join(name), text)?;
  }
  Ok(package)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::testing::TempDir;

  #[test]
  fn every_module_of_the_package_is_built_in() {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../python/lowpo");
    let mut names: Vec<String> = std::fs::read_dir(source)
      .unwrap()
      .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
      .filter(|name| name.ends_with(".py"))
      .collect();
    names.sort();
    assert_eq!(names, FILES.map(|(name, _)| name));
    let dir = TempDir::new("python-package");
    let package = write_to(&dir.0.join("new")).unwrap();
    assert!(package.join("__init__.py").is_file());
  }
}
