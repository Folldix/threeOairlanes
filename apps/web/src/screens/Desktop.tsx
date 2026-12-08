import { useMemo } from "react";
import { Alert, Button, Panel } from "@aero-tunnel/ui";

type Platform = "windows" | "macos" | "linux";
const PLATFORMS: { id: Platform; label: string; file: string }[] = [
  { id: "windows", label: "Windows (x64)", file: "AeroTunnel-windows-x64.msi" },
  { id: "macos", label: "macOS (Apple Silicon / Intel)", file: "AeroTunnel-macos-universal.dmg" },
  { id: "linux", label: "Linux (x64)", file: "AeroTunnel-linux-x64.AppImage" },
];

function detect(): Platform {
  const ua = navigator.userAgent.toLowerCase();
  return ua.includes("win") ? "windows" : ua.includes("mac") ? "macos" : "linux";
}

/** База посилань на збірки; задається при деплої (`VITE_DESKTOP_DOWNLOAD_BASE`). */
const BASE = (import.meta.env["VITE_DESKTOP_DOWNLOAD_BASE"] as string | undefined) ?? "";

export function DesktopScreen() {
  const mine = useMemo(() => detect(), []);
  return (
    <div className="mx-auto flex h-full max-w-3xl flex-col gap-5 overflow-y-auto p-6" data-testid="desktop-page">
      <h1 className="text-2xl font-semibold">AeroTunnel для комп'ютера</h1>
      <p className="text-sm text-muted">
        Те саме LBM-ядро (Rust + wgpu), але нативно в окремому потоці: більші сітки (обмеження браузера не діють), вища швидкість (MLUPS), відкриття кейсів через <code>aerotunnel://</code>.
      </p>
      {!BASE && (
        <Alert kind="info" testId="desktop-unpublished">
          Збірки ще не опубліковано: посилання для завантаження з'являться після першого релізу. Зібрати самостійно: <code>pnpm --filter @aero-tunnel/desktop tauri build</code>.
        </Alert>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        {PLATFORMS.map((p) => (
          <div key={p.id} data-testid={`download-${p.id}`} data-recommended={p.id === mine ? "true" : "false"} className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
            <div className="text-sm font-medium">{p.label}</div>
            {p.id === mine && <span className="text-xs text-emerald-400">рекомендовано для вашої системи</span>}
            {BASE ? (
              <a className="rounded-md bg-accent px-3 py-1.5 text-center text-sm font-medium text-white hover:bg-accent-hover" href={`${BASE.replace(/\/$/, "")}/${p.file}`} download>
                Завантажити
              </a>
            ) : (
              <Button disabled>Незабаром</Button>
            )}
          </div>
        ))}
      </div>
      <Panel title="Чому десктоп">
        <ul className="list-disc pl-5 text-sm">
          <li>Сітки «Висока» і «Дуже висока» без обмежень браузера.</li>
          <li>Повна швидкість GPU (без накладних витрат WebGPU у браузері).</li>
          <li>Відкриття кейсу з веб-редактора: посилання <code>aerotunnel://open?case=…</code>.</li>
        </ul>
      </Panel>
      <Panel title="Системні вимоги">
        <ul className="list-disc pl-5 text-sm">
          <li>GPU з підтримкою Vulkan / Metal / DirectX 12.</li>
          <li>≥ 4 ГіБ відеопам'яті для сітки «Висока».</li>
        </ul>
      </Panel>
      <div className="text-xs text-muted">Потрібен лише швидкий результат? <a className="underline" href="#/editor">Повернутися до браузерного редактора</a>.</div>
    </div>
  );
}
