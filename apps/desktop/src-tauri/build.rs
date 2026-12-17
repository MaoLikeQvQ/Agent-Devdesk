fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "connection",
            "pick_directory",
            "read_dropped_file",
        ]),
    ))
    .expect("failed to build the Tauri application");
}
