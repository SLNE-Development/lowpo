//! A Windows job object around a child process: everything the child starts (the browser processes of its webview
//! included) ends with it, and together they can be given a memory limit. Elsewhere it only kills the child itself.
//!
//! Also compiled into the `lowpo-cli` program, so it depends on nothing of the app.

use std::io;
use std::process::Child;

#[cfg(windows)]
pub struct ProcessJob(windows_sys::Win32::Foundation::HANDLE);

// The handle is only used through calls that are safe from any thread.
#[cfg(windows)]
unsafe impl Send for ProcessJob {}
#[cfg(windows)]
unsafe impl Sync for ProcessJob {}

#[cfg(windows)]
impl ProcessJob {
  /// Puts `child` into a job of its own. The job, and whatever still runs in it, ends when the value is dropped, also
  /// when this process is killed. `memory`: the most bytes all its processes may have committed together.
  pub fn around(child: &Child, memory: Option<u64>) -> io::Result<Self> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
      AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
    };
    // SAFETY: plain Win32 calls; the structure is zeroed and passed with its own size, the handles are valid.
    unsafe {
      let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
      if handle.is_null() {
        return Err(io::Error::last_os_error());
      }
      let job = Self(handle);
      let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      if let Some(bytes) = memory {
        limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
        limits.JobMemoryLimit = usize::try_from(bytes).unwrap_or(usize::MAX);
      }
      let size = u32::try_from(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()).unwrap_or(0);
      if SetInformationJobObject(handle, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size) == 0
        || AssignProcessToJobObject(handle, child.as_raw_handle()) == 0
      {
        return Err(io::Error::last_os_error());
      }
      Ok(job)
    }
  }
}

#[cfg(windows)]
impl Drop for ProcessJob {
  fn drop(&mut self) {
    // SAFETY: the handle was created by `around` and is closed once.
    unsafe {
      windows_sys::Win32::Foundation::CloseHandle(self.0);
    }
  }
}

#[cfg(not(windows))]
pub struct ProcessJob;

#[cfg(not(windows))]
impl ProcessJob {
  pub fn around(_child: &Child, _memory: Option<u64>) -> io::Result<Self> {
    Ok(Self)
  }
}
