use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    env, fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(25);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Clone, Serialize)]
pub struct Connection {
    url: String,
    token: String,
}

#[derive(Deserialize)]
struct Ready {
    ready: bool,
    port: u16,
}

pub struct ServicePaths {
    pub data: PathBuf,
    resources: Option<PathBuf>,
}

impl ServicePaths {
    pub fn from_app(app: &AppHandle) -> Result<Self, String> {
        let data = match env::var_os("AGENT_DEVDESK_DATA_DIR") {
            Some(path) if !path.is_empty() => PathBuf::from(path),
            _ => app
                .path()
                .app_local_data_dir()
                .map_err(|error| format!("无法定位应用数据目录（{error}）"))?,
        };
        let resources = if tauri::is_dev() {
            None
        } else {
            Some(
                app.path()
                    .resource_dir()
                    .map_err(|error| format!("无法定位应用资源目录（{error}）"))?
                    .join("runtime"),
            )
        };
        Ok(Self { data, resources })
    }
}

type ServiceStatus = (Mutex<Option<Result<Connection, String>>>, Condvar);

pub struct Service(Mutex<Managed>);

type StopResult = Result<(), &'static str>;
enum Request {
    Quit,
    Update(mpsc::Sender<StopResult>),
}

impl Service {
    pub fn start(paths: Result<ServicePaths, String>) -> Self {
        Self(Mutex::new(Managed::start(paths)))
    }

    pub fn connection(&self) -> Result<Connection, String> {
        let status = self.0.lock().unwrap().status.clone();
        let response = status.1.wait_timeout_while(status.0.lock().unwrap(), STARTUP_TIMEOUT, |s| s.is_none()).unwrap().0;
        response.clone().unwrap_or_else(|| Err("等待本地服务启动超时".into()))
    }

    pub fn stop(&self) {
        self.0.lock().unwrap().stop();
    }

    pub fn stop_for_update(&self) -> StopResult {
        let managed = self.0.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        managed.stop.send(Request::Update(tx)).map_err(|_| "unknown")?;
        rx.recv_timeout(Duration::from_secs(22)).map_err(|_| "stop")??;
        managed.stop(); // join only after the supervisor observed clean exit and an empty process group
        Ok(())
    }

    pub fn recover(&self, app: &AppHandle) {
        let mut managed = self.0.lock().unwrap();
        if managed.supervisor.lock().unwrap().is_none() {
            *managed = Managed::start(ServicePaths::from_app(app));
            if let Some(window) = app.get_webview_window("main") { let _ = window.reload(); }
        }
    }
}

struct Managed {
    status: Arc<ServiceStatus>,
    stop: mpsc::Sender<Request>,
    supervisor: Mutex<Option<JoinHandle<()>>>,
}

impl Managed {
    fn start(paths: Result<ServicePaths, String>) -> Self {
        let status = Arc::new((Mutex::new(None), Condvar::new()));
        let (stop, stop_requests) = mpsc::channel();
        let worker_status = status.clone();
        let supervisor = thread::spawn(move || {
            let result = paths.and_then(|paths| supervise(paths, &worker_status, stop_requests));
            let reason = result.err().unwrap_or_else(|| "本地服务已停止".to_owned());
            update(&worker_status, Err(reason));
        });

        Self {
            status,
            stop,
            supervisor: Mutex::new(Some(supervisor)),
        }
    }

    fn stop(&self) {
        if let Some(supervisor) = self.supervisor.lock().unwrap().take() {
            let _ = self.stop.send(Request::Quit);
            let _ = supervisor.join();
        }
    }
}

fn update(status: &ServiceStatus, result: Result<Connection, String>) {
    *status.0.lock().unwrap() = Some(result);
    status.1.notify_all();
}

fn packaged_service_entry(runtime: &Path, data: &Path) -> Result<PathBuf, String> {
    let entry = runtime.join("service/dist/server.js");
    if !entry.is_file() {
        return Err("缺少内置本地服务入口 runtime/service/dist/server.js".to_owned());
    }
    // 异步清理旧版本遗留的 runtime-cache 解压目录，不阻塞本次启动。
    let legacy_cache = data.join("runtime-cache");
    if fs::symlink_metadata(&legacy_cache).is_ok() {
        thread::spawn(move || {
            let _ = fs::remove_dir_all(legacy_cache);
        });
    }
    Ok(entry)
}

fn supervise(
    paths: ServicePaths,
    status: &ServiceStatus,
    stop: mpsc::Receiver<Request>,
) -> Result<(), String> {
    let mut data_directory = fs::DirBuilder::new();
    data_directory.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut data_directory, 0o700);
    data_directory
        .create(&paths.data)
        .map_err(|error| format!("无法创建应用数据目录（{error}）"))?;
    let data = fs::canonicalize(&paths.data)
        .map_err(|error| format!("无法定位应用数据目录（{error}）"))?;

    let (node, entry) = if let Some(runtime) = paths.resources {
        (runtime.join("node"), packaged_service_entry(&runtime, &data)?)
    } else {
        (
            env::var_os("AGENT_DEVDESK_NODE")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("node")),
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../service/dist/server.js"),
        )
    };
    if !entry.is_file() {
        return Err("缺少本地服务入口 dist/server.js".to_owned());
    }
    if stop.try_recv().is_ok() {
        return Ok(());
    }

    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("无法生成本地访问令牌（{error}）"))?;
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let mut command = Command::new(node);
    command
        .arg(entry)
        .current_dir(&data)
        .env("AGENT_DEVDESK_PORT", "0")
        .env("AGENT_DEVDESK_TOKEN", &token)
        .env("AGENT_DEVDESK_DATA_DIR", data.as_os_str())
        .env("AGENT_DEVDESK_MANAGED", "1")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(runtime) = Path::new(command.get_program())
        .parent()
        .filter(|path| path.is_absolute())
    {
        let path = env::var_os("PATH").unwrap_or_default();
        let directories = std::iter::once(runtime.to_path_buf()).chain(env::split_paths(&path));
        command.env(
            "PATH",
            env::join_paths(directories)
                .map_err(|error| format!("无法设置本地服务环境（{error}）"))?,
        );
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);

    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动 Node.js 本地服务（{error}）"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let stderr_tail = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(8)));
    let stderr_capture = stderr_tail.clone();
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let mut tail = stderr_capture.lock().unwrap();
            if tail.len() >= 6 {
                tail.pop_front();
            }
            tail.push_back(trimmed.to_owned());
        }
    });
    let (reports, readiness) = mpsc::channel();
    let (responses, control) = mpsc::channel::<Reply>();
    thread::spawn(move || {
        let mut published = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if published {
                if let Ok(reply) = serde_json::from_str::<Reply>(&line) { let _ = responses.send(reply); }
            } else {
                if let Ok(Ready { ready: true, port }) = serde_json::from_str(&line) {
                    if port != 0 {
                        let _ = reports.send(port);
                        published = true;
                    }
                }
            }
        }
    });

    let result = await_exit(&mut child, status, &stop, &readiness, &control, &stderr_tail, token);
    terminate(&mut child);
    result
}

fn await_exit(
    child: &mut Child,
    status: &ServiceStatus,
    stop: &mpsc::Receiver<Request>,
    readiness: &mpsc::Receiver<u16>,
    control: &mpsc::Receiver<Reply>,
    stderr_tail: &Arc<Mutex<VecDeque<String>>>,
    token: String,
) -> Result<(), String> {
    let started = Instant::now();
    let mut token = Some(token);
    loop {
        if let Some(exit) = child
            .try_wait()
            .map_err(|error| format!("无法读取本地服务进程状态（{error}）"))?
        {
            thread::sleep(Duration::from_millis(30));
            let detail = stderr_tail
                .lock()
                .unwrap()
                .back()
                .cloned()
                .unwrap_or_default();
            if detail.is_empty() {
                return Err(format!("本地服务已退出（{exit}）"));
            }
            return Err(format!("本地服务已退出（{exit}）：{detail}"));
        }
        if token.is_some() {
            if let Ok(port) = readiness.try_recv() {
                update(
                    status,
                    Ok(Connection {
                        url: format!("http://127.0.0.1:{port}"),
                        token: token.take().unwrap(),
                    }),
                );
            } else if started.elapsed() >= STARTUP_TIMEOUT {
                return Err("本地服务启动超时".to_owned());
            }
        }
        match stop.recv_timeout(POLL_INTERVAL) {
            Ok(Request::Update(reply)) => {
                let result = if token.is_none() { graceful_stop(child, control) } else { Err("unknown") };
                let _ = reply.send(result);
                if result.is_ok() { return Ok(()); }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            _ => return Ok(()),
        }
    }
}

#[derive(Deserialize)]
struct Reply { update: String, status: String }

fn graceful_stop(child: &mut Child, control: &mpsc::Receiver<Reply>) -> StopResult {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "unknown")?;
    let id = format!("{:032x}", u128::from_ne_bytes(nonce));
    let input = child.stdin.as_mut().ok_or("unknown")?;
    let mut request = |verb: &str| -> Result<String, &'static str> {
        writeln!(input, "{}", serde_json::json!({"update":verb,"id":id})).map_err(|_| "unknown")?;
        let until = Instant::now() + Duration::from_secs(4);
        loop {
            let answer = control.recv_timeout(until.saturating_duration_since(Instant::now())).map_err(|_| "unknown")?;
            if answer.update == id { return Ok(answer.status); }
        }
    };
    for (verb, expected) in [("freeze", "idle"), ("stop", "stopping")] {
        let response = request(verb);
        if response.as_deref() != Ok(expected) {
            let _ = writeln!(input, "{}", serde_json::json!({"update":"resume","id":id}));
            return Err(if response.as_deref() == Ok("busy") { "busy" } else { "unknown" });
        }
    }
    let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
    while Instant::now() < deadline {
        if let Some(exit) = child.try_wait().map_err(|_| "stop")? {
            if !exit.success() { return Err("stop"); }
            #[cfg(unix)]
            if unsafe { libc::kill(-(child.id() as i32), 0) } == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) {
                thread::sleep(POLL_INTERVAL);
                continue;
            }
            return Ok(());
        }
        thread::sleep(POLL_INTERVAL);
    }
    Err("stop")
}

fn terminate(child: &mut Child) {
    if !matches!(child.try_wait(), Ok(Some(_))) {
        #[cfg(not(unix))]
        drop(child.stdin.take());
        #[cfg(unix)]
        // This PID belongs to the spawned child, which has not been reaped yet.
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(POLL_INTERVAL);
        }
        #[cfg(unix)]
        // A child that misses its grace period must not leave its process group running.
        unsafe {
            libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
        }
        let _ = child.kill();
    }
    let _ = child.wait();
}
