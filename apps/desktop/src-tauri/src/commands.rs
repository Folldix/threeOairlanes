//! Неблокуючі Tauri-команди: лише кладуть повідомлення у канал потоку симуляції.

use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

use crate::protocol::{ParamsDto, SimConfigDto};
use crate::sim_thread::{Command, SimHandle};

fn send(state: &State<'_, SimHandle>, cmd: Command) -> Result<(), String> {
    if state.send(cmd) {
        Ok(())
    } else {
        Err("потік симуляції не запущено".to_owned())
    }
}

/// Ініціалізує ядро (асинхронно у потоці симуляції). Готовність — подія
/// `sim://state` `{state:"ready"}`, помилка — `sim://error`.
/// `slices` — Channel із сирими байтами зрізів.
#[tauri::command]
pub fn init_simulation(
    state: State<'_, SimHandle>,
    config: SimConfigDto,
    slices: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    send(&state, Command::Init { config, slices })
}

#[tauri::command]
pub fn start(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Start)
}

#[tauri::command]
pub fn pause(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Pause)
}

#[tauri::command]
pub fn reset(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Reset)
}

#[tauri::command]
pub fn set_params(state: State<'_, SimHandle>, params: ParamsDto) -> Result<(), String> {
    send(&state, Command::SetParams(params))
}
