use super::{source::Release, PUBLIC_KEY};
use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::read::GzDecoder;
use minisign_verify::{PublicKey, Signature};
use std::{collections::HashSet, fs, io::{self, Read}, path::{Component, Path, PathBuf}, process::Command};
use tauri_plugin_updater::Update;

pub const MAX_DOWNLOAD: u64 = 1024 * 1024 * 1024;
const MAX_EXPANDED: u64 = 4 * MAX_DOWNLOAD;
const APP: &str = "Agent-Devdesk.app";
type Result<T> = std::result::Result<T, &'static str>;

pub struct Verified {
    pub release: Release,
    pub update: Update,
    pub bytes: Vec<u8>,
}

fn decode(value: &str) -> Option<String> {
    String::from_utf8(STANDARD.decode(value.trim()).ok()?).ok()
}

pub fn verify(pkg: &Verified, current: &str) -> Result<u64> {
    if !pkg.release.newer_than(current) || pkg.update.version != pkg.release.version
        || pkg.update.signature != pkg.release.signature || pkg.bytes.len() as u64 > MAX_DOWNLOAD {
        return Err("package");
    }
    let key = PublicKey::decode(&decode(PUBLIC_KEY).ok_or("key")?).map_err(|_| "key")?;
    let signature = Signature::decode(&decode(&pkg.release.signature).ok_or("signature")?).map_err(|_| "signature")?;
    key.verify(&pkg.bytes, &signature, true).map_err(|_| "signature")?;
    inspect(&pkg.bytes, &pkg.release.version).ok_or("package")
}

// No extraction, links or OS path resolution. Bound both the decoded stream and
// declared sizes, consume the gzip trailer and validate the actual Mach-O bytes.
fn inspect(bytes: &[u8], version: &str) -> Option<u64> {
    let decoded = GzDecoder::new(bytes).take(MAX_EXPANDED + 1);
    let mut archive = tar::Archive::new(decoded);
    let mut seen = HashSet::new();
    let mut size = 0u64;
    let (mut info, mut executable, mut runtime, mut service) = (false, false, false, false);
    for entry in archive.entries().ok()? {
        let mut entry = entry.ok()?;
        let path = entry.path().ok()?.into_owned();
        let relative = path.strip_prefix(APP).ok()?;
        if !path.components().all(|c| matches!(c, Component::Normal(_))) || seen.len() >= 250_000
            || !seen.insert(path.to_str()?.to_lowercase()) || path.to_str()?.contains('\\') { return None; }
        let kind = entry.header().entry_type();
        if kind.is_dir() { continue; }
        if !kind.is_file() || relative.as_os_str().is_empty() { return None; }
        size = size.checked_add(entry.size())?;
        if size > MAX_EXPANDED { return None; }
        match relative.to_str()? {
            "Contents/Info.plist" => {
                if entry.size() > 1024 * 1024 { return None; }
                let mut data = Vec::new();
                entry.read_to_end(&mut data).ok()?;
                let plist = plist::Value::from_reader(io::Cursor::new(data)).ok()?;
                let dict = plist.as_dictionary()?;
                let get = |name: &str| dict.get(name).and_then(plist::Value::as_string);
                info = get("CFBundleIdentifier") == Some("io.agentdevdesk.desktop")
                    && get("CFBundleShortVersionString") == Some(version) && get("CFBundleVersion") == Some(version)
                    && get("CFBundleExecutable") == Some("agent-devdesk");
            }
            "Contents/MacOS/agent-devdesk" | "Contents/Resources/runtime/node" => {
                let mut header = [0u8; 16];
                entry.read_exact(&mut header).ok()?;
                if entry.header().mode().ok()? & 0o111 == 0 || !arm64(&header, &mut entry) { return None; }
                if relative.ends_with("node") { runtime = true; } else { executable = true; }
            }
            "Contents/Resources/runtime/service/dist/server.js" => service = entry.size() > 0,
            _ => ()
        }
    }
    let mut tail = archive.into_inner();
    let mut block = [0; 8192];
    loop {
        let n = tail.read(&mut block).ok()?;
        if n == 0 { break; }
        if block[..n].iter().any(|&x| x != 0) { return None; }
    }
    (tail.limit() > 0 && info && executable && runtime && service).then_some(size)
}

fn arm64(header: &[u8; 16], rest: &mut impl Read) -> bool {
    if header[..8] == [0xcf,0xfa,0xed,0xfe,12,0,0,1] { return header[12..] == [2,0,0,0]; }
    if header[..4] != [0xca,0xfe,0xba,0xbe] { return false; }
    let count = u32::from_be_bytes(header[4..8].try_into().unwrap());
    if !(1..=32).contains(&count) { return false; }
    let mut arches = vec![0; count as usize * 20];
    arches[..8].copy_from_slice(&header[8..]);
    rest.read_exact(&mut arches[8..]).is_ok() && arches.chunks_exact(20).any(|a| a[..4] == [1,0,0,12])
}

pub struct Backup {
    app: PathBuf,
    directory: tempfile::TempDir,
}

fn available_space(path: &Path) -> Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| "location")?;
    let mut buf = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: statvfs writes a complete structure on success; name is NUL-terminated.
    let stat = unsafe {
        if libc::statvfs(name.as_ptr(), buf.as_mut_ptr()) != 0 { return Err("space"); }
        buf.assume_init()
    };
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

impl Backup {
    pub fn create(size: u64) -> Result<Self> {
        let exe = std::env::current_exe().map_err(|_| "location")?.canonicalize().map_err(|_| "location")?;
        let app = exe.ancestors().nth(3).ok_or("location")?.to_owned();
        if app.extension().and_then(|s| s.to_str()) != Some("app") || exe != app.join("Contents/MacOS/agent-devdesk")
            || app.starts_with("/Volumes") || app.components().any(|p| p.as_os_str() == "AppTranslocation") { return Err("location"); }
        #[cfg(feature="update-fixture")]
        super::fixture::guard(&app)?;
        let parent = app.parent().ok_or("location")?;
        let directory = tempfile::Builder::new().prefix(".devdesk-recovery-").tempdir_in(parent).map_err(|_| "location")?;
        let available = available_space(parent)?;
        if available < size * 3 + 256 * 1024 * 1024 { return Err("space"); }
        let copied = Command::new("/usr/bin/ditto").arg(&app).arg(directory.path().join(APP)).status();
        if !copied.is_ok_and(|s| s.success()) { return Err("location"); }
        Ok(Self { app, directory })
    }

    pub fn replace(self, package: &Verified) -> Result<()> {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| package.update.install(&package.bytes)));
        if matches!(result, Ok(Ok(()))) && self.app.join("Contents/MacOS/agent-devdesk").is_file() { return Ok(()); }
        restore(&self.app, self.directory)
    }
}

fn restore(app: &Path, directory: tempfile::TempDir) -> Result<()> {
    if (app.exists() && fs::rename(app, directory.path().join("failed")).is_err())
        || fs::rename(directory.path().join(APP), app).is_err() {
        let _ = directory.keep();
        return Err("restore");
    }
    Err("install")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn damaged_package_and_wrong_architecture() {
        assert_eq!(inspect(b"broken", "2.0.0"), None);
        let mut header = [0xcf,0xfa,0xed,0xfe,12,0,0,1,0,0,0,0,2,0,0,0];
        assert!(arm64(&header, &mut io::empty()));
        header[4] = 7;
        assert!(!arm64(&header, &mut io::empty()));
    }
    #[test]
    fn failed_replacement_restores_original() {
        let base = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir_in(base.path()).unwrap();
        let app = base.path().join(APP);
        fs::write(&app, "partial").unwrap();
        fs::write(dir.path().join(APP), "original").unwrap();
        assert_eq!(restore(&app, dir), Err("install"));
        assert_eq!(fs::read_to_string(app).unwrap(), "original");
    }
}
