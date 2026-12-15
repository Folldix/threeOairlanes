import { Alert, Button, LineChart, Panel, Stat, AccuracyBadge, useServerStore, useSimStore, isTerminal, CD_COLOR, CL_COLOR, cx, type ChartSeries } from "@aero-tunnel/ui";

const PALETTE = ["#60a5fa", "#f59e0b", "#34d399", "#f472b6", "#a78bfa", "#fb923c"];
const STATUS_UK: Record<string, string> = {
  queued: "у черзі", meshing: "сітка", solving: "розрахунок", postprocessing: "постобробка", done: "готово", failed: "помилка", cancelled: "скасовано",
};

export function ServerScreen() {
  const s = useServerStore();
  const caseName = useSimStore((x) => x.caseDef.name);
  const sel = s.runs.find((r) => r.id === s.selectedId) ?? null;
  const residualSeries: ChartSeries[] = sel
    ? Object.entries(sel.residuals).map(([name, points], i) => ({ name, color: PALETTE[i % PALETTE.length]!, points }))
    : [];
  const active = sel ? !isTerminal(sel.status) : false;
  return (
    <div className="flex h-full" data-testid="server-screen">
      <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto border-r border-line bg-panel p-3">
        <Panel title="Сервер">
          <label className="flex flex-col gap-1 text-xs text-muted">
            Адреса API
            <input
              data-testid="server-url"
              className="rounded border border-line bg-raise px-2 py-1 font-mono text-sm text-fg"
              defaultValue={s.baseUrl}
              spellCheck={false}
              onBlur={(e) => {
                const v = e.target.value.trim().replace(/\/+$/, "");
                if (v && v !== s.baseUrl) s.setBaseUrl(v);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
            />
          </label>
          <Button data-testid="server-submit" variant="primary" disabled={s.busy} onClick={() => void s.submit()}>
            {s.busy ? "Надсилання…" : `Розрахувати на сервері: ${caseName}`}
          </Button>
          <span className="text-xs text-muted">OpenFOAM (snappyHexMesh + simpleFoam). Одна активна задача на користувача.</span>
        </Panel>
        {s.message && <Alert kind={s.message.kind} testId="server-message">{s.message.text}</Alert>}
        <Panel title="Задачі">
          {s.runs.length === 0 && <span className="text-xs text-muted">Ще немає задач.</span>}
          {s.runs.map((r) => (
            <button
              key={r.id}
              type="button"
              data-testid={`server-run-${r.id}`}
              onClick={() => s.select(r.id)}
              className={cx("flex flex-col rounded border px-2 py-1 text-left text-xs", r.id === s.selectedId ? "border-accent-hover" : "border-line")}
            >
              <span className="font-medium text-fg">{r.name}</span>
              <span className="tabular text-muted">{STATUS_UK[r.status] ?? r.status} · {(r.progress * 100).toFixed(0)} %</span>
            </button>
          ))}
        </Panel>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        {!sel ? (
          <span className="text-sm text-muted">Оберіть або створіть задачу.</span>
        ) : (
          <>
            <div className="flex items-center gap-3">
              <h2 className="text-lg font-semibold">{sel.name}</h2>
              <AccuracyBadge kind="server" />
              <span data-testid="server-status" className="text-sm">{STATUS_UK[sel.status] ?? sel.status}{sel.stage ? ` · ${sel.stage}` : ""}</span>
              <span className="ml-auto flex gap-2">
                <Button data-testid="server-refresh" variant="ghost" onClick={() => void s.refresh(sel.id)} title="Перечитати стан задачі з сервера">Оновити стан</Button>
                {active ? (
                  <Button data-testid="server-cancel" variant="danger" onClick={() => void s.cancel(sel.id)}>Скасувати</Button>
                ) : (
                  <Button data-testid="server-remove" variant="ghost" onClick={() => s.remove(sel.id)} title="Прибрати зі списку (на сервері задача лишається)">Прибрати</Button>
                )}
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded bg-raise"><div className="h-full bg-accent-hover" style={{ width: `${sel.progress * 100}%` }} /></div>
            {sel.error && <Alert kind="error">{sel.error}</Alert>}
            <div className="grid gap-4 lg:grid-cols-2">
              <div>
                <h3 className="mb-1 text-xs uppercase text-muted">Залишки (лог. шкала)</h3>
                <LineChart testId="residuals-chart" logY series={residualSeries} xLabel="ітерація" empty="Залишків ще немає" />
              </div>
              <div>
                <h3 className="mb-1 text-xs uppercase text-muted">Cd / Cl</h3>
                <LineChart
                  testId="server-force-chart"
                  series={[
                    { name: "Cd", color: CD_COLOR, points: sel.forces.map((f) => [f.step, f.cd] as const) },
                    { name: "Cl", color: CL_COLOR, points: sel.forces.map((f) => [f.step, f.cl] as const) },
                  ]}
                />
              </div>
            </div>
            <Stat label="Ітерація" value={String(sel.step)} />
            <h3 className="text-xs uppercase text-muted">Лог</h3>
            <pre data-testid="server-log" className="max-h-56 overflow-auto rounded border border-line bg-raise p-2 font-mono text-xs">{sel.logTail.join("\n") || "—"}</pre>
            {sel.result && (
              <Panel title="Результат">
                <Stat label="Cd" value={sel.result.cd?.toFixed(4) ?? "—"} />
                <Stat label="Cl" value={sel.result.cl?.toFixed(4) ?? "—"} />
                <div className="flex flex-wrap gap-2 text-xs">
                  {sel.result.artifacts?.vtk_url && <a className="underline" href={sel.result.artifacts.vtk_url}>VTK</a>}
                  {sel.result.artifacts?.force_history_url && <a className="underline" href={sel.result.artifacts.force_history_url}>CSV сил</a>}
                  {sel.result.artifacts?.log_url && <a className="underline" href={sel.result.artifacts.log_url}>Лог</a>}
                  <a className="underline" href="#/results">Порівняти у «Результатах»</a>
                </div>
              </Panel>
            )}
          </>
        )}
      </section>
    </div>
  );
}
