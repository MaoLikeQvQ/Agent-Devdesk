#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod attachments;
mod service;
mod updates;

use service::{Connection, Service, ServicePaths};
use tauri::{AppHandle, Manager, RunEvent, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
async fn connection(app: AppHandle) -> Result<Connection, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Service>().connection())
        .await
        .map_err(|error| format!("无法读取本地服务状态（{error}）"))?
}

#[tauri::command]
async fn pick_directory(window: WebviewWindow) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择项目文件夹")
            .blocking_pick_folder()
            .map(|selection| {
                selection
                    .into_path()
                    .map_err(|error| format!("无法读取选中的目录（{error}）"))
                    .and_then(|path| {
                        path.into_os_string()
                            .into_string()
                            .map_err(|_| "选中的目录路径不是有效的 UTF-8 文本".to_owned())
                    })
            })
            .transpose()
    })
    .await
    .map_err(|error| format!("无法打开目录选择器（{error}）"))?
}

fn main() {
    #[cfg(feature = "update-fixture")]
    updates::fixture::isolate();
    let builder = tauri::Builder::default();
    #[cfg(not(feature = "update-fixture"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    builder.plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().pubkey(updates::PUBLIC_KEY).build())
        .manage(attachments::DroppedFiles::default())
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(drop) = event {
                window.state::<attachments::DroppedFiles>().remember(drop);
            }
        })
        .on_webview_event(|view, event| {
            if let tauri::WebviewEvent::DragDrop(drop) = event {
                view.state::<attachments::DroppedFiles>().remember(drop);
            }
        })
        .invoke_handler(tauri::generate_handler![
            connection,
            pick_directory,
            attachments::dropped_directories,
            updates::update_status,
            updates::update_preferences,
            updates::update_check,
            updates::update_download,
            updates::update_install
        ])
        .setup(|app| {
            app.manage(Service::start(ServicePaths::from_app(app.handle())));
            updates::start(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start Agent-Devdesk")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, code: None, .. } if updates::installing(app) => api.prevent_exit(),
            RunEvent::WindowEvent { event: WindowEvent::CloseRequested { api, .. }, .. }
                if updates::installing(app) => api.prevent_close(),
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == "main" => app.exit(0),
            RunEvent::Exit => {
                if let Some(service) = app.try_state::<Service>() {
                    service.stop();
                }
            }
            _ => {}
        });
}
