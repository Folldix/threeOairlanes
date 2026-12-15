import { useEffect, useRef } from "react";
import {
  WindTunnelViewport, loadCpSurface,
  type CameraState, type FieldScale, type ModelSpec, type SliceAxis,
} from "@aero-tunnel/render";
import { useThemeStore } from "../theme";

/** Знімок результату для відображення (локальний прогін або серверний). Дані зрізу — f32. */
export interface RunView {
  dims: { nx: number; ny: number; nz: number };
  model: ModelSpec | null;
  flow: { alphaDeg: number; betaDeg: number };
  slice: { axis: SliceAxis; index: number; width: number; height: number; data: Float32Array; scale: Pick<FieldScale, "colormap" | "min" | "max" | "scale"> } | null;
  /** GLB із `_CP` (серверний); `unitScale` — комірок на одиницю GLB (1/dx). */
  cpSurface?: { url: string; unitScale: number } | null;
}

/** Синхронізація камер кількох в'юпортів (обертання/зум в одному повторюється в інших). */
export class CameraSync {
  private views = new Set<WindTunnelViewport>();
  private last: CameraState | null = null;
  register(v: WindTunnelViewport): () => void {
    this.views.add(v);
    if (this.last) v.setCameraState(this.last);
    const off = v.onCameraChange((s) => {
      this.last = s;
      for (const o of this.views) if (o !== v) o.setCameraState(s);
    });
    return () => {
      off();
      this.views.delete(v);
    };
  }
}

/** Недінтерактивний в'юпорт результату (без гізмо/перетягування площини). */
export function ResultViewport({ view, sync, onReady, testId }: {
  view: RunView;
  sync?: CameraSync;
  onReady?: (v: WindTunnelViewport | null) => void;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const vp = useRef<WindTunnelViewport | null>(null);
  const theme = useThemeStore((s) => s.theme);

  useEffect(() => {
    const v = new WindTunnelViewport(ref.current!, { theme: useThemeStore.getState().theme, interactive: false });
    vp.current = v;
    const off = sync?.register(v);
    onReady?.(v);
    return () => {
      off?.();
      onReady?.(null);
      v.dispose();
      vp.current = null;
    };
    // sync/onReady стабільні на життя компонента
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => vp.current?.setTheme(theme), [theme]);

  useEffect(() => {
    const v = vp.current;
    if (!v) return;
    v.setTunnel(view.dims);
    v.setModel(view.model);
    v.setFlow(view.flow.alphaDeg, view.flow.betaDeg);
    const s = view.slice;
    if (s) {
      v.setSlice(s.axis, s.index);
      v.setColorScale(s.scale);
      v.setSliceField(s.width, s.height, s.data);
      v.setSliceVisible(true);
    } else {
      v.setSliceVisible(false);
    }
  }, [view]);

  useEffect(() => {
    const v = vp.current;
    const cp = view.cpSurface;
    if (!v || !cp) {
      v?.setCpSurface(null);
      return;
    }
    let cancelled = false;
    void fetch(cp.url)
      .then((r) => {
        // підписане посилання могло прострочитись (403) — не намагаємось розбирати XML-помилку як GLB
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((b) => loadCpSurface(b, cp.unitScale))
      .then((surf) => {
        if (!cancelled) v.setCpSurface(surf.mesh);
      })
      .catch(() => v.setCpSurface(null));
    return () => {
      cancelled = true;
    };
  }, [view.cpSurface]);

  return <div ref={ref} data-testid={testId} className="absolute inset-0" />;
}
