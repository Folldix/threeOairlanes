use crate::error::{Result, SolverError};

/// GPU-контекст: пристрій, черга та інформація про адаптер.
#[derive(Clone)]
pub struct GpuContext {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_info: wgpu::AdapterInfo,
}

impl GpuContext {
    /// Асинхронно створює пристрій (Vulkan/DX12/Metal нативно, WebGPU у браузері).
    pub async fn new() -> Result<Self> {
        // Лише основні бекенди (Vulkan/DX12/Metal/WebGPU): GL-фолбек нестабільний
        // (на частині Windows-драйверів падає ще при enumerate).
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = wgpu::Backends::PRIMARY;
        let instance = wgpu::Instance::new(desc);
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                ..Default::default()
            })
            .await
            .map_err(|e| SolverError::AdapterUnavailable(e.to_string()))?;
        let adapter_info = adapter.get_info();
        let (device, queue) = adapter
            .request_device(&wgpu::DeviceDescriptor {
                label: Some("aerotunnel-device"),
                required_limits: adapter.limits(),
                ..Default::default()
            })
            .await
            .map_err(|e| SolverError::DeviceRequest(e.to_string()))?;
        Ok(Self {
            device,
            queue,
            adapter_info,
        })
    }
}
