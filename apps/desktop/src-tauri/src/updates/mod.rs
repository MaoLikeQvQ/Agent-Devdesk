mod package;
mod source;
#[cfg(feature = "update-fixture")]
pub mod fixture;

use crate::service::{Service, ServicePaths};
use package::{Backup, Verified, MAX_DOWNLOAD};
use serde::{Deserialize, Serialize};
use source::{Discovery, Release};
use std::{fs, future::{poll_fn, Future}, path::{Path, PathBuf}, sync::{Arc, Mutex}, task::Poll, thread, time::{Duration, Instant}};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[cfg(not(feature = "update-fixture"))]
pub const PUBLIC_KEY: &str = match option_env!("DEVDESK_UPDATE_PUBLIC_KEY") { Some(key) => key, None => "" };
#[cfg(feature = "update-fixture")]
pub const PUBLIC_KEY: &str = env!("DEVDESK_FIXTURE_PUBLIC_KEY");

#[derive(Debug)]
struct Failure { code: &'static str, retry: Option<String> }
impl From<&'static str> for Failure {
    fn from(code: &'static str) -> Self { Self { code, retry: None } }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Preferences { auto_check: bool, auto_download: bool }
impl Default for Preferences {
    fn default() -> Self { Self { auto_check: true, auto_download: true } }
}
impl Preferences {
    fn load(path: &Path) -> Result<Self, ()> {
        match fs::read(path) {
            Ok(data) => serde_json::from_slice(&data).map_err(|_| ()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(_) => Err(()),
        }
    }
    fn save(self, path: &Path) -> Result<(), ()> {
        let directory = path.parent().ok_or(())?;
        fs::create_dir_all(directory).map_err(|_| ())?;
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| ())?;
        serde_json::to_writer(&mut file, &self).map_err(|_| ())?;
        file.as_file().sync_all().map_err(|_| ())?;
        file.persist(path).map_err(|_| ())?;
        Ok(())
    }
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    revision: u64,
    current: String,
    #[serde(flatten)] prefs: Preferences,
    phase: &'static str,
    version: Option<String>,
    notes: Option<String>,
    downloaded: u64,
    total: Option<u64>,
    candidate: Option<String>,
    error: Option<&'static str>,
    retry_after: Option<String>,
}

struct State {
    view: Snapshot,
    path: Option<PathBuf>,
    release: Option<Release>,
    verified: Option<Arc<Verified>>,
    next: Instant,
}
type Controller = Mutex<State>;

#[derive(Clone)]
enum Action { Check, Scheduled, DownloadAndInstall(u64), Install(String) }
const PERIOD: Duration = Duration::from_secs(6 * 3600);
const START: Duration = Duration::from_secs(10);
impl State {
    fn new(path: Option<PathBuf>, current: String, now: Instant) -> Self {
        let prefs = path.as_deref().ok_or(()).and_then(Preferences::load);
        let error = prefs.is_err().then_some("preferences");
        let view = Snapshot { current, phase: if error.is_some() { "error" } else { "idle" }, error,
            prefs: prefs.unwrap_or(Preferences { auto_check: false, auto_download: false }), ..Default::default() };
        Self { view, path, release: None, verified: None, next: now + START }
    }
    fn publish(&mut self, app: &AppHandle) {
        self.view.revision += 1;
        let _ = app.emit_to("main", "desktop-update", &self.view);
    }
    fn begin(&mut self, action: &Action, now: Instant) -> bool {
        let v = &mut self.view;
        if matches!(action, Action::Scheduled) {
            if !v.prefs.auto_check || now < self.next { return false; }
            self.next = now + PERIOD;
        }
        if matches!(v.phase, "checking" | "downloading" | "verifying" | "installing") { return false; }
        v.phase = match action {
            Action::Check | Action::Scheduled => "checking",
            Action::DownloadAndInstall(revision) if *revision == v.revision && v.phase == "available" && self.release.is_some() => "downloading",
            Action::Install(id) if matches!(v.phase, "ready" | "deferred") && v.candidate.as_ref() == Some(id) => "installing",
            _ => return false,
        };
        v.candidate = None;
        v.error = None;
        v.retry_after = None;
        true
    }
    fn after_verification(&mut self, action: &Action) {
        if matches!(action, Action::DownloadAndInstall(_)) {
            self.view.phase = "installing";
        } else {
            self.ready(None);
        }
    }
    fn ready(&mut self, reason: Option<&'static str>) {
        self.view.phase = if reason.is_some() { "deferred" } else { "ready" };
        self.view.error = reason;
        self.view.candidate = Some(format!("{}:{}", self.view.version.as_deref().unwrap_or_default(), self.view.revision + 1));
    }
    fn discovered(&mut self, result: Discovery) -> Option<Release> {
        let release = match result {
            Discovery::New(release) => Some(release),
            Discovery::Unpublished => { self.view.phase = "unpublished"; None }
            Discovery::Current => { self.view.phase = "current"; None }
        };
        self.view.version = release.as_ref().map(|r| r.version.clone());
        self.view.notes = release.as_ref().map(|r| r.notes.clone());
        self.release = release.clone();
        if let (Some(old), Some(new)) = (&self.verified, &release) {
            if old.release.version == new.version && old.release.signature == new.signature {
                self.ready(None);
                return None;
            }
        }
        self.verified = None;
        self.view.downloaded = 0;
        self.view.total = None;
        let found = release?;
        if !self.view.prefs.auto_download { self.view.phase = "available"; return None; }
        self.view.phase = "downloading";
        Some(found)
    }
}

fn change<T>(app: &AppHandle, f: impl FnOnce(&mut State) -> T) -> T {
    let controller = app.state::<Controller>();
    let mut state = controller.lock().unwrap();
    let output = f(&mut state);
    state.publish(app);
    output
}
fn snapshot(app: &AppHandle) -> Snapshot { app.state::<Controller>().lock().unwrap().view.clone() }
pub fn installing(app: &AppHandle) -> bool {
    app.try_state::<Controller>().is_some_and(|state| state.lock().unwrap().view.phase == "installing")
}

pub fn start(app: &AppHandle) {
    let path = ServicePaths::from_app(app).ok().map(|p| p.data.join("desktop-updates.json"));
    app.manage(Mutex::new(State::new(path, app.package_info().version.to_string(), Instant::now())));
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(START).await;
            launch(&handle, Action::Scheduled);
        }
    });
    #[cfg(feature = "update-fixture")]
    fixture::start(app.clone());
}

fn launch(app: &AppHandle, action: Action) -> Snapshot {
    let controller = app.state::<Controller>();
    let mut state = controller.lock().unwrap();
    if state.begin(&action, Instant::now()) {
        state.publish(app);
        let handle = app.clone();
        thread::spawn(move || {
            let result = match action {
                Action::Install(_) => install(&handle, None),
                _ => tauri::async_runtime::block_on(check(&handle, action))
                    .and_then(|size| match size {
                        Some(size) => install(&handle, Some(size)),
                        None => Ok(()),
                    }),
            };
            if let Err(err) = result {
                change(&handle, |s| {
                    if matches!(err.code, "busy" | "unknown" | "location" | "space") && s.verified.is_some() {
                        s.ready(Some(err.code));
                    } else {
                        if s.view.phase != "checking" { s.verified = None; }
                        s.view.error = Some(err.code);
                        s.view.retry_after = err.retry;
                        s.view.phase = "error";
                    }
                });
            }
        });
    }
    state.view.clone()
}

async fn check(app: &AppHandle, action: Action) -> Result<Option<u64>, Failure> {
    let current = snapshot(app).current;
    let next = if matches!(action, Action::DownloadAndInstall(_)) {
        app.state::<Controller>().lock().unwrap().release.clone()
    } else {
        let result = source::discover(&current).await?;
        change(app, |s| s.discovered(result))
    };
    let Some(release) = next else { return Ok(None); };
    let update = source::bind(app, &release).await?;
    let mut progress = 0u64;
    let mut last = Instant::now() - Duration::from_secs(1);
    let too_large = std::cell::Cell::new(false);
    let bytes = {
        let mut future = std::pin::pin!(update.download(|chunk, total| {
            progress = progress.saturating_add(chunk as u64);
            if progress > MAX_DOWNLOAD || total.unwrap_or(0) > MAX_DOWNLOAD { too_large.set(true); return; }
            if last.elapsed() >= Duration::from_millis(150) {
                change(app, |s| { s.view.downloaded = progress; s.view.total = total; });
                last = Instant::now();
            }
        }, || change(app, |s| s.view.phase = "verifying")));
        poll_fn(|cx| {
            let result = future.as_mut().poll(cx);
            if too_large.get() { return Poll::Ready(Err("package")); }
            result.map_err(|error| match error {
                tauri_plugin_updater::Error::Minisign(_) => "signature",
                _ => "download",
            })
        }).await?
    };
    let package = Verified { release, update, bytes };
    change(app, |s| s.view.downloaded = package.bytes.len() as u64);
    let size = package::verify(&package, &current)?;
    change(app, |s| {
        s.verified = Some(Arc::new(package));
        s.after_verification(&action);
    });
    Ok(matches!(action, Action::DownloadAndInstall(_)).then_some(size))
}

fn install(app: &AppHandle, verified_size: Option<u64>) -> Result<(), Failure> {
    let pkg = app.state::<Controller>().lock().unwrap().verified.clone().ok_or("package")?;
    let size = match verified_size {
        Some(size) => size,
        None => package::verify(&pkg, &snapshot(app).current)?,
    };
    let backup = Backup::create(size)?;
    let service = app.state::<Service>();
    service.stop_for_update()?;
    if let Err(code) = backup.replace(&pkg) {
        if code != "restore" { service.recover(app); }
        return Err(code.into());
    }
    app.restart()
}

fn main_window(window: &WebviewWindow) -> Result<&AppHandle, ()> {
    if window.label() != "main" { return Err(()); }
    Ok(window.app_handle())
}
#[tauri::command]
pub fn update_status(window: WebviewWindow) -> Result<Snapshot, ()> { Ok(snapshot(main_window(&window)?)) }
#[tauri::command]
pub fn update_preferences(window: WebviewWindow, auto_check: bool, auto_download: bool) -> Result<Snapshot, ()> {
    let app = main_window(&window)?;
    let controller = app.state::<Controller>();
    let mut state = controller.lock().unwrap();
    if state.view.phase == "installing" { return Err(()); }
    let prefs = Preferences { auto_check, auto_download };
    prefs.save(state.path.as_deref().ok_or(())?)?;
    if auto_check && !state.view.prefs.auto_check { state.next = Instant::now() + START; }
    state.view.prefs = prefs;
    state.publish(app);
    Ok(state.view.clone())
}
#[tauri::command]
pub fn update_check(window: WebviewWindow) -> Result<Snapshot, ()> { Ok(launch(main_window(&window)?, Action::Check)) }
#[tauri::command]
pub fn update_download(window: WebviewWindow, revision: u64) -> Result<Snapshot, ()> { Ok(launch(main_window(&window)?, Action::DownloadAndInstall(revision))) }
#[tauri::command]
pub fn update_install(window: WebviewWindow, candidate: String) -> Result<Snapshot, ()> {
    Ok(launch(main_window(&window)?, Action::Install(candidate)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn controlled_clock_and_single_flight() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prefs.json");
        let now = Instant::now();
        let mut s = State::new(Some(path.clone()), "1.0.0".into(), now);
        assert_eq!(s.view.prefs, Preferences::default());
        assert!(!s.begin(&Action::Scheduled, now));
        assert!(s.begin(&Action::Scheduled, now + START));
        assert!(!s.begin(&Action::Check, now + START));
        s.discovered(Discovery::Current);
        assert!(!s.begin(&Action::Scheduled, now + PERIOD));
        assert!(s.begin(&Action::Scheduled, now + PERIOD * 4));
        s.discovered(Discovery::Unpublished);
        assert!(!s.begin(&Action::Scheduled, now + PERIOD * 4));
        for auto_check in [true,false] { for auto_download in [true,false] {
            let prefs = Preferences { auto_check, auto_download };
            prefs.save(&path).unwrap();
            let mut s = State::new(Some(path.clone()), "1.0.0".into(), now);
            assert_eq!(s.view.prefs, prefs);
            assert_eq!(s.begin(&Action::Scheduled, now + START), auto_check);
            if !auto_check { assert!(s.begin(&Action::Check, now)); }
            let r = Release { version: "2.0.0".into(), notes: String::new(), signature: "test".into(), url: String::new() };
            assert_eq!(s.discovered(Discovery::New(r)).is_some(), auto_download);
            let manual = Action::DownloadAndInstall(s.view.revision);
            assert!(!s.begin(&Action::DownloadAndInstall(s.view.revision + 1), now));
            assert_eq!(s.begin(&manual, now), !auto_download);
            assert!(!s.begin(&manual, now));
            if auto_download {
                s.after_verification(if auto_check { &Action::Scheduled } else { &Action::Check });
                assert_eq!(s.view.phase, "ready");
            } else {
                s.after_verification(&manual);
                assert_eq!(s.view.phase, "installing");
                assert!(s.view.candidate.is_none());
                s.ready(Some("busy"));
                assert_eq!(s.view.phase, "deferred");
            }
            assert!(!s.begin(&Action::Install("stale".into()), now));
            let confirm = Action::Install(s.view.candidate.clone().unwrap());
            assert!(s.begin(&confirm, now));
            assert!(!s.begin(&confirm, now));
        }}
    }
}
