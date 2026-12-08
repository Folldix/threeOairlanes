import { create } from "zustand";
import { useThemeStore, type AppTheme } from "./theme";

/**
 * Режим презентації: ховає бічні панелі/навігацію (CSS за `[data-presentation="true"]`), збільшує шрифт
 * лічильників і легенд та вмикає світлу тему; при виході повертає попередню тему.
 */
export const usePresentationStore = create<{ on: boolean; set(v: boolean): void; toggle(): void }>((set, get) => {
  let prevTheme: AppTheme | null = null;
  const apply = (on: boolean): void => {
    if (typeof document !== "undefined") document.documentElement.dataset["presentation"] = on ? "true" : "false";
  };
  apply(false);
  return {
    on: false,
    set(v) {
      if (v === get().on) return;
      const theme = useThemeStore.getState();
      if (v) {
        prevTheme = theme.theme;
        theme.setTheme("light");
      } else if (prevTheme) {
        theme.setTheme(prevTheme);
        prevTheme = null;
      }
      apply(v);
      set({ on: v });
    },
    toggle: () => get().set(!get().on),
  };
});
