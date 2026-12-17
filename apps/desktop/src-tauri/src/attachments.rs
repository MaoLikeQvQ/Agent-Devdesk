use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{ipc::Response, DragDropEvent, State};

const MAX_BYTES: u64 = 12 * 1024 * 1024;

#[derive(Default)]
pub struct DroppedFiles(Mutex<Option<(Instant, Vec<PathBuf>)>>);

impl DroppedFiles {
    pub fn remember(&self, event: &DragDropEvent) {
        if let DragDropEvent::Drop { paths, .. } = event {
            if let Ok(mut recent) = self.0.lock() {
                *recent = Some((Instant::now(), paths.clone()));
            }
        }
    }

    // Only a file from the current native drop may be consumed, once.
    fn take(&self, path: &Path) -> Result<(), String> {
        let mut recent = self.0.lock().map_err(|_| "无法读取拖放状态")?;
        let (time, paths) = recent.as_mut().ok_or("请重新拖入文件")?;
        if time.elapsed() > Duration::from_secs(30) {
            return Err("请重新拖入文件".to_owned());
        }
        let index = paths
            .iter()
            .position(|item| item == path)
            .ok_or("请重新拖入文件")?;
        paths.swap_remove(index);
        Ok(())
    }
}

#[tauri::command]
pub async fn read_dropped_file(
    path: PathBuf,
    files: State<'_, DroppedFiles>,
) -> Result<Response, String> {
    files.take(&path)?;
    tauri::async_runtime::spawn_blocking(move || read_file(&path).map(Response::new))
        .await
        .map_err(|_| "无法读取拖入的文件".to_owned())?
}

fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = path.symlink_metadata().map_err(|_| "无法读取拖入的文件")?;
    if !metadata.is_file() {
        return Err("请拖入普通文件".to_owned());
    }
    if metadata.len() > MAX_BYTES {
        return Err("附件不能超过 12 MB".to_owned());
    }
    let file = std::fs::File::open(path).map_err(|_| "无法打开拖入的文件")?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取拖入的文件")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("附件不能超过 12 MB".to_owned());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_current_dropped_files_can_be_consumed_once() {
        let state = DroppedFiles::default();
        let first = PathBuf::from("first.txt");
        let second = PathBuf::from("second.png");
        assert!(state.take(&first).is_err());
        state.remember(&DragDropEvent::Drop {
            paths: vec![first.clone()],
            position: Default::default(),
        });
        assert!(state.take(&second).is_err());
        state.remember(&DragDropEvent::Drop {
            paths: vec![second.clone()],
            position: Default::default(),
        });
        assert!(state.take(&first).is_err());
        assert!(state.take(&second).is_ok());
        assert!(state.take(&second).is_err());
    }

    #[test]
    fn reads_original_bytes_and_rejects_directories_and_oversized_files() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_file(dir.path()).is_err());
        let path = dir.path().join("附件.bin");
        std::fs::write(&path, [0, 255, 8]).unwrap();
        assert_eq!(read_file(&path).unwrap(), [0, 255, 8]);
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert!(read_file(&path).is_err());
    }
}
