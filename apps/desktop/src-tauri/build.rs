fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "connection",
            "pick_directory",
            "dropped_directories",
        ]),
    ))
    .expect("failed to build the Tauri application");
}
