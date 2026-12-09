//! Нативна оболонка AeroTunnel: 3D-симуляція в окремому потоці, бінарні Channels,
//! діалоги, файли проєкту `.aero`, deep links `aerotunnel://`.

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

mod commands;
mod deeplink;
mod geometry_store;
mod gpu_info;
mod project;
mod protocol;
mod sim_thread;
mod vram;

use std::sync::Arc;

use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::deeplink::{DeepLinkPayload, EVENT_DEEPLINK, PendingDeepLink};
use crate::sim_thread::{Event, EventFn};

fn handle_urls(app: &tauri::AppHandle, urls: &[String]) {
    for raw in urls {
        match deeplink::parse(raw) {
            Ok(payload) => dispatch(app, payload),
            Err(e) => eprintln!("deep link {raw}: {e}"),
        }
    }
}

fn dispatch(app: &tauri::AppHandle, payload: DeepLinkPayload) {
    // Зберігаємо як «очікуваний» (фронт може ще не слухати) і шлемо подію.
    if let Some(p) = app.try_state::<PendingDeepLink>()
        && let Ok(mut g) = p.0.lock()
    {
        *g = Some(payload.clone());
    }
    if let Err(e) = app.emit(EVENT_DEEPLINK, payload) {
        eprintln!("emit {EVENT_DEEPLINK}: {e}");
    }
}

pub fn run() {
    let result = tauri::Builder::default()
        // single-instance має бути першим; з feature `deep-link` переспрямовує URL у перший процес.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(geometry_store::GeometryStore::default())
        .manage(geometry_store::MaskStore::default())
        .manage(PendingDeepLink::default())
        .setup(|app| {
            // Updater лише в release: у dev `plugins.updater.pubkey` може бути плейсхолдером
            // (парсинг ключа при ініціалізації плагіна інакше валить запуск).
            #[cfg(all(not(debug_assertions), any(target_os = "macos", windows, target_os = "linux")))]
            {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }
            let handle = app.handle().clone();
            let events: EventFn = Arc::new(move |e| {
                let res = match e {
                    Event::Stats(s) => handle.emit(protocol::EVENT_STATS, s),
                    Event::Error(s) => handle.emit(protocol::EVENT_ERROR, s),
                    Event::State(s) => handle.emit(protocol::EVENT_STATE, s),
                };
                if let Err(err) = res {
                    eprintln!("emit: {err}");
                }
            });
            app.manage(sim_thread::spawn(events)?);

            // Dev: зареєструвати схему в системі (в інсталяторі її ставить tauri.conf.json).
            #[cfg(any(windows, target_os = "linux"))]
            if cfg!(debug_assertions)
                && let Err(e) = app.deep_link().register_all()
            {
                eprintln!("реєстрація aerotunnel://: {e}");
            }
            let h2 = app.handle().clone();
            app.deep_link().on_open_url(move |ev| {
                let urls: Vec<String> = ev.urls().iter().map(ToString::to_string).collect();
                handle_urls(&h2, &urls);
            });
            // Холодний старт через URL.
            match app.deep_link().get_current() {
                Ok(Some(urls)) => {
                    let urls: Vec<String> = urls.iter().map(ToString::to_string).collect();
                    handle_urls(app.handle(), &urls);
                }
                Ok(None) => {}
                Err(e) => eprintln!("deep link get_current: {e}"),
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::init_simulation,
            commands::start,
            commands::pause,
            commands::reset,
            commands::set_params,
            commands::set_slice,
            commands::dispose,
            commands::take_display_mesh,
            commands::set_particles,
            commands::load_obstacle_mask,
            commands::get_gpu_info,
            commands::load_geometry,
            commands::load_geometry_bytes,
            commands::pick_geometry_file,
            commands::pick_project_open,
            commands::pick_project_save,
            commands::save_project,
            commands::open_project,
            commands::take_pending_deeplink,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("помилка Tauri: {e}");
        std::process::exit(1);
    }
}
