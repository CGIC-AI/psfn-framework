// No console window beside the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{fs, path::{Path, PathBuf}, sync::Mutex, time::{Duration, Instant}};

use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent, webview::DownloadEvent};

/// The page comes out of the program itself. Nothing else may take its place in the window.
fn is_ours(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        // Windows serves it under this name instead.
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        // An export is made by the page and has its address inside of this one.
        "blob" => url.path().parse().is_ok_and(|inner| is_ours(&inner)),
        _ => false,
    }
}

/// What the page answers when it was asked whether the window may close. It can call nothing here, so it goes to an address
/// that leads nowhere. True: everything is saved.
fn answer(url: &Url) -> Option<bool> {
    match url.path() {
        "/window/close" if is_ours(url) => Some(true),
        "/window/stay" if is_ours(url) => Some(false),
        _ => None,
    }
}

/// A page that has not answered for this long has stopped. Whoever closes the window again then closes it.
const PATIENCE: Duration = Duration::from_secs(2);

/// Since when the page is being asked whether the window may close.
#[derive(Default)]
struct Asked(Mutex<Option<Instant>>);

impl Asked {
    /// The window shall close. True: without asking any more.
    fn again(&self) -> bool {
        self.0.lock().unwrap().get_or_insert_with(Instant::now).elapsed() > PATIENCE
    }
    fn answered(&self) {
        *self.0.lock().unwrap() = None;
    }
}

/// Where exports go. Not every system names a folder for downloads, and the one that it names may be gone.
fn downloads(named: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    let folder = named.or_else(|| Some(home?.join("Downloads")))?;
    fs::create_dir_all(&folder).ok()?;
    Some(folder)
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
        // Two programs would save the same worlds. Whoever starts it again gets the window that is there.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .manage(Asked::default())
        .setup(|app| {
            let (saving, loading) = (app.handle().clone(), app.handle().clone());
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Embodiment")
                .inner_size(1280.0, 820.0)
                .min_inner_size(360.0, 480.0)
                .on_navigation(move |url| match answer(url) {
                    Some(may_close) => {
                        loading.state::<Asked>().answered();
                        if let (true, Some(window)) = (may_close, loading.get_webview_window("main")) {
                            let _ = window.destroy();
                        }
                        false
                    }
                    None => is_ours(url),
                })
                // An export of the page goes where every browser would put it. Choosing a file to open needs nothing of ours.
                .on_download(move |_, event| {
                    if let DownloadEvent::Requested { destination, .. } = event {
                        let path = saving.path();
                        let Some(folder) = downloads(path.download_dir().ok(), path.home_dir().ok()) else { return false };
                        *destination = free_place(&folder, &plain_name(destination), Path::exists);
                    }
                    true
                })
                .build()?;
            // What was changed a moment ago is not saved yet, and the page needs its window for that.
            let asking = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !asking.state::<Asked>().again() && asking.eval("askedToClose()").is_ok() {
                        api.prevent_close();
                    }
                }
            });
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
        for ours in ["tauri://localhost/index.html", "http://tauri.localhost/", "https://tauri.localhost/index.html", "blob:tauri://localhost/5f0c"] {
            assert!(is_ours(&ours.parse().unwrap()), "{ours}");
        }
        for other in ["https://example.org/", "http://localhost/", "file:///etc/hostname", "tauri://elsewhere/", "https://tauri.localhost.example.org/", "blob:https://example.org/5f0c", "data:text/html,x"] {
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

    #[test]
    fn hears_only_from_its_own_page_that_the_window_may_close() {
        let hear = |url: &str| answer(&url.parse().unwrap());
        assert_eq!(hear("tauri://localhost/window/close"), Some(true));
        assert_eq!(hear("http://tauri.localhost/window/stay"), Some(false));
        assert_eq!(hear("tauri://localhost/index.html"), None);
        assert_eq!(hear("https://example.org/window/close"), None);
    }

    #[test]
    fn closes_a_window_whose_page_has_stopped() {
        let asked = Asked::default();
        assert!(!asked.again() && !asked.again());
        *asked.0.lock().unwrap() = Instant::now().checked_sub(PATIENCE * 2);
        assert!(asked.again());
        asked.answered();
        assert!(!asked.again());
    }

    #[test]
    fn always_has_a_folder_for_downloads() {
        let home = std::env::temp_dir().join(format!("embodiment-home-{}", std::process::id()));
        assert_eq!(downloads(None, Some(home.clone())), Some(home.join("Downloads")));
        assert!(home.join("Downloads").is_dir());
        assert_eq!(downloads(Some(home.join("Named")), Some(home.clone())), Some(home.join("Named")));
        assert_eq!(downloads(None, None), None);
        fs::remove_dir_all(home).unwrap();
    }

    /// The page cannot reach anything of the computer. Whoever adds a command or a permission has to decide that here as well.
    #[test]
    fn gives_the_page_no_access_to_the_computer() {
        let here = Path::new(env!("CARGO_MANIFEST_DIR"));
        let config: serde_json::Value = serde_json::from_str(&fs::read_to_string(here.join("tauri.conf.json")).unwrap()).unwrap();
        assert_eq!(config["app"]["security"]["capabilities"], serde_json::json!([]));
        assert!(config["app"]["withGlobalTauri"].is_null());
        assert!(!here.join("capabilities").exists() && !here.join("permissions").exists());
        let context: tauri::Context = tauri::generate_context!();
        assert!(context.config().app.security.capabilities.is_empty());
        // Put together here, so that this line is not itself what it looks for.
        for word in [["invoke", "handler"].join("_"), ["tauri::", "command"].concat()] {
            assert!(!include_str!("main.rs").contains(&word), "{word}");
        }
    }
}
