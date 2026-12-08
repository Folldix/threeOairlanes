import { useEffect } from "react";
import { EXAMPLES, type ExampleId } from "@aero-tunnel/domain";
import { Alert, Button, useSimStore } from "@aero-tunnel/ui";
import { navigate } from "../router";

const BLURB: Record<ExampleId, string> = {
  sphere: "Класичний тест Cd(Re): осесиметричний слід.",
  cylinder: "Вихрова доріжка Кармана (квазі-2D екструзія).",
  naca0012: "Профіль крила: кут атаки, підйомна сила.",
  ahmed: "Еталонне тіло автомобільної аеродинаміки.",
};

export function StartScreen() {
  const webgpu = useSimStore((s) => s.webgpuAvailable);
  const kind = useSimStore((s) => s.backendKind);
  const caps = useSimStore((s) => s.caps);
  const loadExample = useSimStore((s) => s.loadExample);
  const loadModelFile = useSimStore((s) => s.loadModelFile);
  const probe = useSimStore((s) => s.probe);
  useEffect(() => probe(), [probe]);
  const ok = kind === "tauri" || webgpu;

  const open = async (id: ExampleId) => {
    await loadExample(id);
    navigate("/editor");
  };

  return (
    <div className="mx-auto flex h-full max-w-5xl flex-col gap-6 overflow-y-auto p-6">
      <section>
        <h1 className="text-2xl font-semibold">Віртуальна аеродинамічна труба</h1>
        <p className="mt-1 text-sm text-muted">
          LBM-розрахунок обтікання прямо у браузері на WebGPU. Оберіть приклад або завантажте власну модель (STL / OBJ / GLB).
        </p>
      </section>

      <div data-testid="webgpu-status" data-available={ok ? "true" : "false"}>
        {ok ? (
          <Alert kind="info">
            {kind === "tauri" ? "Нативний бекенд (Tauri)." : "WebGPU доступний."}
            {caps?.adapterName ? ` Адаптер: ${caps.adapterName}.` : ""}
            {caps?.maxCells ? ` Ліміт сітки: ≈ ${(caps.maxCells / 1e6).toFixed(1)} млн комірок.` : ""}
          </Alert>
        ) : (
          <Alert kind="error" testId="webgpu-missing">
            WebGPU недоступний у цьому браузері. Потрібен Chrome/Edge 113+ (або Safari 18+) з увімкненим WebGPU. Альтернатива —{" "}
            <a className="underline" href="#/desktop">десктопна версія</a> або <a className="underline" href="#/server">серверний розрахунок</a>.
          </Alert>
        )}
      </div>

      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Приклади">
        {EXAMPLES.map((e) => (
          <button
            key={e.id}
            type="button"
            data-testid={`start-example-${e.id}`}
            onClick={() => void open(e.id)}
            className="flex flex-col gap-1 rounded-lg border border-line bg-panel p-4 text-left transition-colors hover:border-accent-hover"
          >
            <span className="text-lg font-medium">{e.title}</span>
            <span className="text-xs text-muted">{BLURB[e.id]}</span>
            <span className="tabular mt-2 text-xs">Re = {e.re}</span>
            {e.referenceCd && <span className="text-xs text-muted">{e.referenceCd}</span>}
          </button>
        ))}
      </section>

      <section className="flex flex-wrap items-center gap-3">
        <label className="inline-flex cursor-pointer items-center gap-2">
          <input
            data-testid="start-file-input"
            type="file"
            accept=".stl,.obj,.glb"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void f.arrayBuffer().then((b) => loadModelFile(f.name, b)).then(() => navigate("/editor"));
            }}
          />
          <span className="rounded-md border border-line bg-raise px-3 py-1.5 text-sm font-medium hover:brightness-110">Завантажити власну модель…</span>
        </label>
        <Button variant="ghost" onClick={() => navigate("/editor")}>Відкрити редактор</Button>
        <Button variant="ghost" onClick={() => navigate("/server")}>Серверні задачі</Button>
      </section>
    </div>
  );
}
