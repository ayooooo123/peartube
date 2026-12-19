//! PearTube for the Mac: a GPUI window over the P2P worklet (peartube::worker)
//! and peartube-media's player. It joins a tracker, lists its entries grouped
//! by title, and plays one in the window.

#![forbid(unsafe_code)]

mod app;
mod cast_screen;
mod discover_search;
mod discover_video;
mod external_settings;
mod external_ui;
mod home;
mod list;
mod listen;
mod music;
mod music_player;
mod network;
mod pairing_screen;
mod pip;
mod play;
mod qr;
mod settings_screen;
mod sleeves;
mod theme;
mod video;
mod watch;

pub(crate) use peartube::{
    api, catalog, catalog_shelves, external_api, liked_songs, mini_drag, playback_continuity,
    search_rank, video_queue,
};

use std::borrow::Cow;
use std::path::PathBuf;

use gpui_kit::assets::{Assets, icon_assets};
use gpui_kit::base::Root;
use gpui_kit::*;

actions!(peartube, [Quit]);

// Unified Listen and Watch & player icons from Lucide.
icon_assets!(PlayerIcons, [
    Captions, Volume2, RotateCcw, Cast, Tv, TvMinimalPlay, QrCode, Info,
    Ellipsis, ChevronDown, ChevronRight, ChevronLeft, Sparkles, Share2,
    SlidersHorizontal, Check, Plus, Search, Download, X, Heart,
    Play, Pause, SkipBack, SkipForward, Shuffle, Repeat, Repeat1, ListMusic,
    ArrowUp, ArrowDown,
    Minimize2, Maximize2, Music, Film, Video, Compass, UserPlus, Disc3, Headphones, Globe,
    House, Menu, Activity, Clapperboard, Copy, Lock, LockOpen, RefreshCw, Settings
]);
/// gpui-component's icons plus the player's.
struct AppAssets;

impl AssetSource for AppAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        match PlayerIcons.load(path)? {
            Some(svg) => Ok(Some(svg)),
            None => Assets.load(path),
        }
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut paths = Assets.list(path)?;
        paths.extend(PlayerIcons.list(path)?);
        Ok(paths)
    }
}

/// The one lock every launch takes before the worklet can open the Corestore. A second launch
/// fails here, raises the running app through LaunchServices, and exits without touching the
/// store (otherwise rocksdb reports "file descriptor could not be locked").
fn app_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("PEARTUBE_STORAGE")
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Application Support/PearTube"))
}

fn hold_single_instance() -> Option<std::fs::File> {
    let dir = app_data_dir()?;
    let _ = std::fs::create_dir_all(&dir);
    let lock_path = dir.join("instance.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .ok()?;
    match file.try_lock() {
        Ok(()) => Some(file),
        Err(_) => {
            // Another PearTube owns the store: raise it, do not start a second worklet.
            if let Ok(exe) = std::env::current_exe()
                && let Some(bundle) = peartube::update::bundle_of(&exe)
            {
                let _ = std::process::Command::new("open").arg("-a").arg(bundle).status();
            }
            None
        }
    }
}

fn main() {
    // The update helper, which the app starts as it quits to install an update.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some(peartube::update::FINISH_UPDATE) {
        if let Some(dir) = app_data_dir() {
            peartube::update::finish(&dir, args.get(2).map(String::as_str));
        }
        return;
    }
    let _instance_lock = match hold_single_instance() {
        Some(lock) => lock,
        None => return,
    };
    // Before anything opens the engine's store: while the update helper runs, a bundle that it
    // swapped in for another version quits, and the helper puts the previous version back.
    if let Some(dir) = app_data_dir()
        && let Err(err) = std::env::current_exe()
            .and_then(std::fs::canonicalize)
            .and_then(|exe| peartube::update::check_installed(&dir, &exe))
    {
        eprintln!("peartube: not starting: the update this app restarted into ({:?})", err.kind());
        return;
    }
    let (url_tx, url_rx) = futures_channel::mpsc::unbounded::<String>();
    for arg in std::env::args().skip(1) {
        if arg.starts_with("peartube:") {
            let _ = url_tx.unbounded_send(arg);
        }
    }
    // GPUI's default client is a null one: artwork never loads without this.
    let app = gpui_kit::application().with_assets(AppAssets);
    app.on_open_urls(move |urls| {
        for url in urls {
            let _ = url_tx.unbounded_send(url);
        }
    });
    let mut url_rx = Some(url_rx);
    app.run(move |cx: &mut App| {
        gpui_kit::init(cx);
        theme::apply(cx);
        play::bind_keys(cx);
        cx.bind_keys([KeyBinding::new("cmd-q", Quit, None)]);
        // Every quit ends here: Cmd-Q, the menu, the last window, the Dock and logout
        // (applicationWillTerminate). The updater closes before the callback returns: GPUI
        // gives quit futures only 200 ms.
        cx.on_app_quit(|_| {
            peartube::update::stop();
            async {}
        })
        .detach();
        cx.on_action(|_: &Quit, cx| {
            peartube::worker::lock_vault_if_running();
            cx.quit();
        });
        cx.set_menus([Menu { name: "PearTube".into(), items: vec![MenuItem::action("Quit PearTube", Quit)], disabled: false }]);

        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, size(px(1280.), px(820.)), cx))),
            titlebar: Some(TitlebarOptions {
                title: None,
                appears_transparent: true,
                traffic_light_position: Some(point(px(16.), px(14.))),
            }),
            window_min_size: Some(size(px(480.), px(360.))),
            app_id: Some("com.peartube.app".into()),
            ..Default::default()
        };
        let rx = url_rx.take().unwrap_or_else(|| futures_channel::mpsc::unbounded().1);
        let main_handle = cx
            .open_window(options, move |window, cx| {
                let view = cx.new(|cx| app::PearTube::new(rx, window, cx));
                cx.new(|cx| Root::new(view, window, cx).bg(transparent_black()))
            })
            .expect("open the window");
        let main_id = main_handle.window_id();
        cx.on_window_closed(move |cx, _| {
            let main_alive = cx.windows().iter().any(|w| w.window_id() == main_id);
            if !main_alive || cx.windows().is_empty() {
                for win in cx.windows() {
                    let _ = win.update(cx, |_, window, _| window.remove_window());
                }
                peartube::worker::lock_vault_if_running();
                cx.quit();
            }
        })
        .detach();
        cx.activate(true);
    });
}
