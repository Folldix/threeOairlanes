//! Визначення відеопам'яті адаптера через DXGI (лише Windows). Єдиний модуль з `unsafe`.
#![allow(unsafe_code)]

/// Dedicated / shared пам'ять адаптера в байтах.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DxgiMemory {
    pub dedicated: u64,
    pub shared: u64,
}

/// Шукає адаптер за PCI vendor/device id. `None`, якщо не знайдено (або не Windows).
#[cfg(windows)]
pub fn dxgi_memory(vendor: u32, device: u32) -> Option<DxgiMemory> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    // SAFETY: звичайні COM-виклики DXGI без передачі сирих вказівників; об'єкти звільняються Drop.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut i = 0;
        while let Ok(adapter) = factory.EnumAdapters1(i) {
            i += 1;
            let Ok(desc) = adapter.GetDesc1() else {
                continue;
            };
            if desc.VendorId == vendor && desc.DeviceId == device {
                return Some(DxgiMemory {
                    dedicated: desc.DedicatedVideoMemory as u64,
                    shared: desc.SharedSystemMemory as u64,
                });
            }
        }
        None
    }
}

#[cfg(not(windows))]
pub fn dxgi_memory(_vendor: u32, _device: u32) -> Option<DxgiMemory> {
    None
}
