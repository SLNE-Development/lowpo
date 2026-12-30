mod agent_tools;
mod batch;
mod batch_files;
mod bridge;
mod cli;
mod file_jobs;
mod file_locks;
mod files;
mod fonts;
mod git;
mod jobs;
mod mac_menu;
mod mcassets;
mod mcp;
mod model_files;
mod process_job;
mod projects;
mod python_package;
mod shares;
#[cfg(test)]
mod testing;
mod texlib;
mod tools;
mod updater;
mod workers;
mod workspace;
mod workspace_tools;
mod github;

use std::sync::Arc;

use bridge::Bridge;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

/// The files the system starts Lowpo with (a double-click). The user chose them, so their shares count.
fn started_with(files: Vec<String>) -> Vec<String> {
  files.iter().for_each(|file| shares::record(file.as_ref()));
  files
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // Started with a verb of the command line: one command without a window, next to a running editor.
  let call = cli::invocation();
  let mut context = tauri::generate_context!();
  let startup_files = updater::StartupFiles::default();
  let mut builder = tauri::Builder::default();
  if call.is_some() {
    // It creates its own, hidden one.
    context.config_mut().app.windows.clear();
  } else {
    let startup = updater::file_arguments(&std::env::args().collect::<Vec<_>>(), &std::env::current_dir().unwrap_or_default());
    startup_files.add(started_with(startup));
    // Tauri's default menu ends the app on Cmd+Q without asking the window (`mac_menu.rs`).
    #[cfg(target_os = "macos")]
    {
      builder = builder.menu(mac_menu::build).on_menu_event(mac_menu::handle);
    }
    // A second start (double-click on a .lowpo file while Lowpo runs) hands its files to the running editor.
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
      updater::open_files(app, started_with(updater::file_arguments(&args, std::path::Path::new(&cwd))));
    }));
  }
  builder
    .plugin(tauri_plugin_dialog::init())
    // Only for its scope, to which the dialog plugin adds what the user picked. It gets no `fs:`
    // permission in `capabilities`, so the webview can call none of its commands.
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .manage(mcassets::McAssetsState::default())
    .manage(updater::UpdaterState::default())
    .manage(startup_files)
    .manage(workers::Workers::default())
    // A (re)loading editor page has lost what it was asked: fail those calls and send nothing until it registers again.
    .on_page_load(|webview, payload| {
      if webview.label() == bridge::MAIN_WINDOW
        && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
        && let Some(bridge) = webview.app_handle().try_state::<Arc<Bridge>>()
      {
        bridge.page_loading();
      }
    })
    .setup(move |app| {
      let settings = app.path().app_config_dir()?;
      file_locks::init(&settings);
      app.manage(workspace::init(&settings));
      app.manage(texlib::init(&settings));
      if let Some(call) = call {
        return cli::setup(app, call);
      }
      let picked = app.try_fs_scope().ok_or("The file system plugin is not set up")?;
      picked.listen(|event| {
        if let tauri::scope::fs::Event::PathAllowed(path) = event {
          shares::record(path);
        }
      });
      updater::record_start(app.handle());
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      let token = mcp::load_or_create_token(&settings.join("mcp-token"))?;
      let bridge = Arc::new(Bridge::new(app.handle().clone(), token));
      app.manage(bridge.clone());
      mcp::start(bridge);
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      bridge::mcp_register_commands,
      bridge::mcp_respond,
      bridge::mcp_status,
      jobs::job_cancel_native,
      jobs::reveal_path,
      jobs::open_path,
      updater::update_check,
      updater::update_download,
      updater::update_install,
      updater::update_health,
      updater::update_confirm_started,
      updater::update_rollback_prepare,
      updater::update_rollback_start,
      updater::startup_files,
      batch_files::batch_list_files,
      batch_files::batch_stat,
      batch_files::batch_read_text,
      batch_files::batch_read_bytes,
      batch_files::batch_write_text,
      batch_files::batch_write_bytes,
      files::read_text_file,
      files::read_linked_text_file,
      files::read_java_model_file,
      files::read_binary_file,
      files::write_text_file,
      files::write_palette_file,
      files::project_file_times,
      files::refused_paths,
      files::write_binary_file,
      files::write_obj_export,
      model_files::read_java_asset_file,
      model_files::read_bbmodel_file,
      model_files::list_model_files_in,
      model_files::write_converted_model,
      fonts::fonts_list,
      fonts::fonts_outline,
      workspace::project_list,
      workspace::project_add,
      workspace::project_remove,
      workspace::project_rename,
      workspace::project_list_dir,
      workspace::project_read_text,
      workspace::project_read_binary,
      workspace::project_write_text,
      workspace::project_write_binary,
      workspace::project_create_dir,
      workspace::project_move,
      workspace::project_trash,
      workspace::project_reveal,
      workspace::git_status,
      workspace::git_branches,
      workspace::git_switch_branch,
      workspace::git_commit,
      workspace::git_fetch,
      workspace::git_pull_apply,
      workspace::git_push,
      workspace::github_account,
      workspace::github_set_client_id,
      workspace::github_login_start,
      workspace::github_login_wait,
      workspace::github_login_token,
      workspace::github_login_cancel,
      workspace::github_logout,
      workspace::github_repos,
      workspace::github_owners,
      workspace::github_create_repo,
      workspace::github_clone,
      mcassets::mc_assets_detect,
      mcassets::mc_assets_open,
      mcassets::mc_assets_close,
      mcassets::mc_assets_info,
      mcassets::mc_assets_read,
      mcassets::mc_assets_list,
      mcassets::mc_assets_read_skin,
      texlib::texlib_folders,
      texlib::texlib_add_folder,
      texlib::texlib_remove_folder,
      texlib::texlib_scan,
      texlib::texlib_read,
      texlib::texlib_read_text,
      texlib::texlib_write,
      texlib::texlib_trash,
      texlib::texlib_move,
      texlib::texlib_stat,
      texlib::texlib_list_files,
      texlib::texlib_reveal,
      agent_tools::app_info,
      agent_tools::mcp_regenerate_token,
      agent_tools::script_read_file,
      agent_tools::script_python_info,
      agent_tools::script_run_python,
      agent_tools::script_reply,
      cli::cli_request,
      cli::cli_note,
      cli::cli_print,
      cli::cli_next_line,
      cli::cli_stdin,
      cli::cli_exit,
      workers::worker_start,
      workers::worker_send,
      workers::worker_stop,
      file_jobs::file_jobs_append,
      file_jobs::file_jobs_read,
      file_jobs::file_jobs_copy,
      file_jobs::file_jobs_hash,
      file_jobs::file_jobs_temp,
      file_jobs::file_jobs_remove_temp,
      file_jobs::file_jobs_data_path,
      file_locks::file_locks_take,
      file_locks::file_locks_release,
      file_locks::file_locks_list,
      file_locks::file_locks_check,
    ])
    .build(context)
    .expect("error while running Lowpo")
    .run(|_app, _event| {
      // macOS does not pass opened files as arguments but as an event.
      #[cfg(target_os = "macos")]
      if let tauri::RunEvent::Opened { urls } = _event {
        updater::open_files(_app, started_with(updater::file_urls(&urls)));
      }
    });
}

#[cfg(test)]
mod tests {
  use super::*;

  #[cfg(windows)]
  #[test]
  fn the_share_of_a_file_lowpo_is_started_with_counts_as_chosen() {
    let start = |args: &[&str], cwd: &str| {
      let args: Vec<String> = std::iter::once("lowpo.exe").chain(args.iter().copied()).map(String::from).collect();
      started_with(updater::file_arguments(&args, cwd.as_ref()))
    };
    // A relative argument is on the share of the folder the process was started in.
    assert_eq!(start(&["chair.lowpo"], r"\\start-relative\models\x"), [r"\\start-relative\models\x\chair.lowpo"]);
    start(&[r"\\start-absolute\models\chair.lowpo", r"\\start-other\models\notes.txt"], r"C:\work");
    let shares = shares::chosen();
    assert!(!shares.refuses(r"\\start-relative\models\oak.png"));
    assert!(!shares.refuses(r"\\start-absolute\models\oak.png"));
    assert!(shares.refuses(r"\\start-other\models\oak.png"));
  }
}
