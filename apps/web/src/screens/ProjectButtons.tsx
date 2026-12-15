import { useState } from "react";
import { parseCaseCreate } from "@aero-tunnel/domain";
import { Button, useSimStore } from "@aero-tunnel/ui";
import { openProjectWithDialog, saveProjectWithDialog } from "@aero-tunnel/solver-backend";

/** Нативні «Відкрити/Зберегти .aero» (лише в десктопі). Модель після відкриття треба вибрати файлом повторно. */
export function ProjectButtons() {
  const [note, setNote] = useState<string | null>(null);
  const run = (f: () => Promise<string | null>) => () => {
    f().then(setNote).catch((e: unknown) => setNote(e instanceof Error ? e.message : String(e)));
  };
  return (
    <div className="flex items-center gap-2" data-testid="project-buttons">
      <Button
        variant="ghost"
        data-testid="project-open"
        onClick={run(async () => {
          const p = await openProjectWithDialog();
          if (!p) return null;
          const c = parseCaseCreate(p.case);
          if (!c) return "Файл .aero містить некоректний кейс — його не відкрито.";
          useSimStore.getState().setCase(() => c);
          return p.geometryWarning ?? (p.geometry ? `Відкрито (модель ${p.geometry.name} відновлено в ядрі)` : "Відкрито");
        })}
      >
        Відкрити .aero
      </Button>
      <Button
        variant="ghost"
        data-testid="project-save"
        onClick={run(async () => {
          const path = await saveProjectWithDialog(useSimStore.getState().caseDef);
          return path ? `Збережено: ${path}` : null;
        })}
      >
        Зберегти .aero
      </Button>
      {note && <span className="max-w-xs truncate text-xs text-muted" title={note}>{note}</span>}
    </div>
  );
}
