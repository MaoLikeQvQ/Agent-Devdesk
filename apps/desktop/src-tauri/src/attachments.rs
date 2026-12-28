use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{DragDropEvent, State};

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

    // Check and consume the whole native drop atomically, never a partial batch.
    fn take(&self, requested: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
        let mut recent = self.0.lock().map_err(|_| "无法读取拖放状态")?;
        let (time, paths) = recent.as_ref().ok_or("请重新拖入文件")?;
        if time.elapsed() > Duration::from_secs(30) || paths != requested {
            return Err("请重新拖入文件".to_owned());
        }
        Ok(recent.take().unwrap().1)
    }
}

#[tauri::command]
pub async fn dropped_directories(
    paths: Vec<PathBuf>,
    files: State<'_, DroppedFiles>,
) -> Result<Vec<PathBuf>, String> {
    let paths = files.take(&paths)?;
    tauri::async_runtime::spawn_blocking(move || directories(paths))
        .await
        .map_err(|_| "无法识别拖入的目录".to_owned())
}

fn directories(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    paths.into_iter().filter(|path| path.is_dir()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_current_dropped_files_can_be_consumed_once() {
        let state = DroppedFiles::default();
        let first = vec![PathBuf::from("first.txt")];
        let second = vec![PathBuf::from("folder"), PathBuf::from("second.png")];
        assert!(state.take(&first).is_err());
        state.remember(&DragDropEvent::Drop {
            paths: first.clone(),
            position: Default::default(),
        });
        assert!(state.take(&second).is_err());
        state.remember(&DragDropEvent::Drop {
            paths: second.clone(),
            position: Default::default(),
        });
        assert!(state.take(&first).is_err());
        assert!(state.take(&second[..1]).is_err());
        assert_eq!(state.take(&second).unwrap(), second);
        assert!(state.take(&second).is_err());
    }

    #[test]
    fn distinguishes_directories_from_files_without_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("文件");
        std::fs::File::create(&path).unwrap();
        let folder = dir.path().to_path_buf();
        assert_eq!(directories(vec![path, folder.clone()]), vec![folder]);
    }
}
