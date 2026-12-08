import { create } from "zustand";
import type { WindTunnelViewport } from "@aero-tunnel/render";

/** Запит зміни ракурсу камери (1–4); `nonce` дозволяє повторити той самий ракурс. */
export const useViewStore = create<{ view: { n: 1 | 2 | 3 | 4; nonce: number } | null; requestView(n: 1 | 2 | 3 | 4): void }>((set, get) => ({
  view: null,
  requestView: (n) => set({ view: { n, nonce: (get().view?.nonce ?? 0) + 1 } }),
}));

let primary: WindTunnelViewport | null = null;
/** Головний в'юпорт редактора — для експорту PNG. */
export const registerPrimaryViewport = (v: WindTunnelViewport | null): void => {
  primary = v;
};
export const getPrimaryViewport = (): WindTunnelViewport | null => primary;
