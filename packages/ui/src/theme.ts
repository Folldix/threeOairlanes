import { create } from "zustand";

export type AppTheme = "dark" | "light";
const KEY = "aerotunnel.theme";

function apply(t: AppTheme): void {
  if (typeof document === "undefined") return;
  const el = document.documentElement;
  el.classList.toggle("light", t === "light");
  el.classList.toggle("dark", t === "dark");
}

function initial(): AppTheme {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    if (v === "light" || v === "dark") return v;
  } catch {
    /* localStorage недоступний */
  }
  return "dark";
}

/** Тема застосунку. За замовчуванням темна; світла — режим презентації (в'юпорт також світлий). */
export const useThemeStore = create<{ theme: AppTheme; setTheme(t: AppTheme): void; toggle(): void }>((set, get) => {
  const t = initial();
  apply(t);
  return {
    theme: t,
    setTheme(next) {
      apply(next);
      try {
        localStorage.setItem(KEY, next);
      } catch {
        /* ignore */
      }
      set({ theme: next });
    },
    toggle: () => get().setTheme(get().theme === "dark" ? "light" : "dark"),
  };
});
