import { useEffect, useMemo } from "react";
import { ProjectButtons } from "./ProjectButtons";
import {
  Alert, DesktopHint, ForceChart, IssueList, RunControls, ViewportCanvas, Wizard, useHotkeys, useSimStore,
} from "@aero-tunnel/ui";

export function EditorScreen() {
  const history = useSimStore((s) => s.history);
  const webgpu = useSimStore((s) => s.webgpuAvailable);
  const kind = useSimStore((s) => s.backendKind);
  const errorBlocking = useSimStore((s) => s.issues.some((i) => i.severity === "error"));
  const issues = useSimStore((s) => s.issues);
  const warnings = useMemo(() => issues.filter((i) => i.severity !== "error"), [issues]);
  const geometryBusy = useSimStore((s) => s.geometryBusy);
  const probe = useSimStore((s) => s.probe);
  useHotkeys(true);
  useEffect(() => {
    probe();
    // залишаючи екран, ставимо розрахунок на паузу (не знищуємо — результати лишаються)
    return () => useSimStore.getState().pause();
  }, [probe]);

  return (
    <div className="flex h-full">
      <aside data-hide-in-presentation className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto border-r border-line bg-panel p-3" data-testid="sidebar">
        {kind === "wasm" && !webgpu && (
          <Alert kind="error" testId="webgpu-alert">WebGPU недоступний. Потрібен Chrome/Edge 113+ або <a className="underline" href="#/desktop">десктоп</a>.</Alert>
        )}
        <Wizard />
        {warnings.length > 0 && (
          <div className="rounded-lg border border-line p-2">
            <IssueList issues={warnings} />
          </div>
        )}
        {errorBlocking && <DesktopHint reason="Не вміщується у браузер? Відкрийте цей кейс у десктопі." />}
      </aside>
      <section className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-3 border-b border-line bg-panel px-3 py-2">
          <RunControls />
          {kind === "tauri" && <ProjectButtons />}
          {geometryBusy && <span className="text-xs text-muted">Обробка моделі у воркері…</span>}
          <span className="ml-auto hidden text-xs text-muted lg:block">Пробіл — старт/пауза · R — скинути · 1–4 — ракурси · P — презентація</span>
        </div>
        <div className="min-h-0 flex-1">
          <ViewportCanvas />
        </div>
        <div className="border-t border-line bg-panel p-3">
          <ForceChart history={history} />
        </div>
      </section>
    </div>
  );
}

