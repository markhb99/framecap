//! Automatic updates from the project's GitHub Releases. Each release
//! carries a small `latest.json` that names the new version and links its
//! signed installers; an update is only installed if its signature matches
//! the public key built into the app.

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current: String,
    notes: Option<String>,
}

fn e(err: impl std::fmt::Display) -> String {
    err.to_string()
}

/// The newer version waiting on GitHub, if there is one.
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    let update = app.updater().map_err(e)?.check().await.map_err(e)?;
    Ok(update.map(|u| UpdateInfo { version: u.version.clone(), current: u.current_version.clone(), notes: u.body.clone() }))
}

/// Downloads and installs the update, then starts the new version. Sends
/// "update-progress" (0 to 1, or -1 when the size isn't known) as it goes.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let update = app.updater().map_err(e)?.check().await.map_err(e)?.ok_or("You already have the latest version.")?;
    let mut got: u64 = 0;
    let progress = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                got += chunk as u64;
                let f = total.filter(|t| *t > 0).map(|t| got as f64 / t as f64).unwrap_or(-1.0);
                let _ = progress.emit("update-progress", f);
            },
            || {},
        )
        .await
        .map_err(e)?;
    // On Windows the installer has already closed Framecap and will start
    // the new version; on Mac the app was replaced in place.
    app.restart();
}
