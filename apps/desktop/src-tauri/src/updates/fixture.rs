//! Compiled only into disposable, path-bound update acceptance builds.
use super::*;
const ROOT: &str = env!("DEVDESK_FIXTURE_ROOT");

pub fn guard(app: &Path) -> Result<(), &'static str> {
    let root = Path::new(ROOT);
    let canonical = |p: &Path| p.canonicalize().ok().as_deref() == Some(p);
    if !root.file_name().unwrap_or_default().to_string_lossy().starts_with("devdesk-upgrade-")
        || !canonical(root) || !canonical(app) || !canonical(&root.join("data"))
        || app != root.join("installed/Agent-Devdesk.app") || !root.join("fixture").is_file() {
        return Err("location");
    }
    Ok(())
}

pub fn isolate() {
    let exe = std::env::current_exe().unwrap().canonicalize().unwrap();
    guard(exe.ancestors().nth(3).unwrap()).expect("fixture outside disposable installation");
    std::env::set_var("AGENT_DEVDESK_DATA_DIR", Path::new(ROOT).join("data"));
    std::env::set_var("HOME", Path::new(ROOT).join("home"));
}

pub fn start(app: AppHandle) {
    thread::spawn(move || {
        let root = Path::new(ROOT);
        let pid = std::process::id();
        let window = app.get_webview_window("main").unwrap();
        let connected = app.state::<Service>().connection().is_ok();
        let script = include_str!("fixture.js").replace("__PROJECT_PATH__", &serde_json::to_string(&root.join("project")).unwrap());
        for _ in 0..2400 {
            thread::sleep(Duration::from_millis(250));
            let _ = window.eval(&script);
            let view = snapshot(&app);
            let step = window.url().ok().and_then(|url| url.fragment().map(str::to_owned)).unwrap_or_default();
            let report = serde_json::json!({"pid":pid,"connected":connected,"step":step,"update":view});
            let path = root.join(format!("{pid}.tmp"));
            if fs::write(&path, report.to_string()).is_ok() { let _ = fs::rename(path, root.join("status.json")); }
            if (step == "verified" || root.join("quit").exists()) && !installing(&app) {
                app.exit(0);
                return;
            }
        }
        if !installing(&app) { app.exit(1); }
    });
}
