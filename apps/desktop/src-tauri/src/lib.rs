//! Нативна оболонка AeroTunnel: симуляція в окремому потоці, бінарні Channels.

mod commands;
mod protocol;
mod sim_thread;

use tauri::Manager;

pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            let handle = sim_thread::spawn(app.handle().clone())?;
            app.manage(handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::init_simulation,
            commands::start,
            commands::pause,
            commands::reset,
            commands::set_params,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("помилка Tauri: {e}");
        std::process::exit(1);
    }
}
