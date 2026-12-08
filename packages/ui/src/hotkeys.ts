import { useEffect } from "react";
import { useSimStore } from "./store";
import { useViewStore } from "./viewRegistry";

const isTyping = (t: EventTarget | null): boolean => {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
};

/** Пробіл — старт/пауза, R — скидання, 1–4 — ракурси камери. Не спрацьовує у полях вводу. */
export function useHotkeys(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      const s = useSimStore.getState();
      switch (e.key) {
        case " ":
        case "Spacebar":
          // на кнопці пробіл уже викликає click
          if (e.target instanceof HTMLElement && e.target.tagName === "BUTTON") return;
          e.preventDefault();
          if (s.status === "running") s.pause();
          else void s.start();
          break;
        case "r":
        case "R":
        case "к":
        case "К":
          e.preventDefault();
          void s.reset();
          break;
        case "1":
        case "2":
        case "3":
        case "4":
          useViewStore.getState().requestView(Number(e.key) as 1 | 2 | 3 | 4);
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
