fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "connection",
            "pick_directory",
            "dropped_directories",
            "update_status", "update_preferences", "update_check", "update_download", "update_install",
        ]),
    ))
    .expect("failed to build the Tauri application");
}
