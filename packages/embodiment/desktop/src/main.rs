// No console window beside the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};

use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder, webview::DownloadEvent};

/// The page comes out of the program itself. Nothing else may take its place in the window.
fn is_ours(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        // Windows serves it under this name instead.
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// The last part of a name that a page proposes, or a name of our own.
fn plain_name(proposed: &Path) -> PathBuf {
    proposed.file_name().map_or_else(|| PathBuf::from("embodiment-export"), PathBuf::from)
}

/// A file with this name that is not there yet, so that no export replaces another.
fn free_place(folder: &Path, name: &Path, taken: impl Fn(&Path) -> bool) -> PathBuf {
    let stem = name.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let ending = name.extension().map(|one| format!(".{}", one.to_string_lossy())).unwrap_or_default();
    std::iter::once(folder.join(name))
        .chain((2..).map(|number| folder.join(format!("{stem} ({number}){ending}"))))
        .find(|place| !taken(place))
        .expect("there is always another number")
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Embodiment")
                .inner_size(1280.0, 820.0)
                .min_inner_size(360.0, 480.0)
                .on_navigation(is_ours)
                // An export of the page goes where every browser would put it. Choosing a file to open needs nothing of ours.
                .on_download(move |_, event| {
                    if let DownloadEvent::Requested { destination, .. } = event {
                        let Ok(folder) = handle.path().download_dir() else { return false };
                        *destination = free_place(&folder, &plain_name(destination), Path::exists);
                    }
                    true
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the window could not be opened");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_on_its_own_page() {
        for ours in ["tauri://localhost/index.html", "http://tauri.localhost/", "https://tauri.localhost/index.html"] {
            assert!(is_ours(&ours.parse().unwrap()), "{ours}");
        }
        for other in ["https://example.org/", "http://localhost/", "file:///etc/hostname", "tauri://elsewhere/", "https://tauri.localhost.example.org/"] {
            assert!(!is_ours(&other.parse().unwrap()), "{other}");
        }
    }

    #[test]
    fn never_replaces_a_file_and_never_leaves_the_folder() {
        let folder = Path::new("/downloads");
        let taken = |place: &Path| ["/downloads/room.zip", "/downloads/room (2).zip"].iter().any(|one| place == Path::new(one));
        assert_eq!(free_place(folder, &plain_name(Path::new("/tmp/../etc/room.zip")), taken), Path::new("/downloads/room (3).zip"));
        assert_eq!(free_place(folder, &plain_name(Path::new("..")), taken), Path::new("/downloads/embodiment-export"));
    }
}
