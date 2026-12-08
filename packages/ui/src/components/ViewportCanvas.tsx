import { useEffect, useRef } from "react";
import { FieldViewport, VIRIDIS_STOPS } from "@aero-tunnel/render";
import { liveMetrics, useSimStore } from "../store";

export function ViewportCanvas() {
  const ref = useRef<HTMLDivElement>(null);
  const caseDef = useSimStore((s) => s.caseDef);
  const subscribeSlice = useSimStore((s) => s.subscribeSlice);
  const vp = useRef<FieldViewport | null>(null);

  useEffect(() => {
    const v = new FieldViewport(ref.current!);
    vp.current = v;
    const off = subscribeSlice((s) => v.updateField(s.width, s.height, s.data));
    return () => {
      off();
      v.dispose();
      vp.current = null;
    };
  }, [subscribeSlice]);

  const { size_x, size_y } = caseDef.domain;
  const g = caseDef.geometry;
  const cyl =
    g.kind === "cylinder"
      ? { cx: g.center?.[0] ?? size_x * 0.25, cy: g.center?.[1] ?? size_y / 2, r: g.diameter / 2 }
      : undefined;
  useEffect(() => {
    vp.current?.setDomain(cyl ? { sizeX: size_x, sizeY: size_y, cylinder: cyl } : { sizeX: size_x, sizeY: size_y });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size_x, size_y, cyl?.cx, cyl?.cy, cyl?.r]);

  // Шкала |u|/U_in: 0..1.5 -> viridis; ядро віддає решіткові u, ділимо на u_inlet кейсу.
  const uInlet = useSimStore((s) => liveMetrics(s).uLat);
  useEffect(() => {
    vp.current?.setScale(uInlet, 1.5);
  }, [uInlet]);

  return (
    <div className="relative h-full w-full" style={{ background: "#1E1F22" }}>
      <div ref={ref} className="absolute inset-0" />
      <Colorbar />
    </div>
  );
}

function Colorbar() {
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 w-56 text-xs text-zinc-300">
      <div className="mb-1">|u| / U∞</div>
      <div className="h-2.5 rounded" style={{ background: `linear-gradient(to right, ${VIRIDIS_STOPS.join(", ")})` }} />
      <div className="mt-0.5 flex justify-between font-mono" style={{ fontVariantNumeric: "tabular-nums" }}>
        <span>0</span>
        <span>0.75</span>
        <span>1.5</span>
      </div>
    </div>
  );
}
