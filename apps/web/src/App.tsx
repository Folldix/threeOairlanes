import { useEffect, useState } from "react";
import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { parseDesktopDeepLink } from "@aero-tunnel/domain";
import { isTauri, onDeepLink } from "@aero-tunnel/solver-backend";
import { AccuracyBadge, Button, cx, useSimStore, useThemeStore } from "@aero-tunnel/ui";
import { ROUTES, navigate, useRoute, type Route } from "./router";
import { StartScreen } from "./screens/Start";
import { EditorScreen } from "./screens/Editor";
import { ResultsScreen } from "./screens/Results";
import { ServerScreen } from "./screens/Server";
import { DesktopScreen } from "./screens/Desktop";

const SCREENS: Record<Route, () => React.JSX.Element> = {
  "/": StartScreen,
  "/editor": EditorScreen,
  "/results": ResultsScreen,
  "/server": ServerScreen,
  "/desktop": DesktopScreen,
};

export function App() {
  const route = useRoute();
  const theme = useThemeStore((s) => s.theme);
  const toggle = useThemeStore((s) => s.toggle);
  const kind = useSimStore((s) => s.backendKind);
  const Screen = SCREENS[route];
  const [linkNote, setLinkNote] = useState<string | null>(null);

  // Deep link `aerotunnel://open?case=...` (лише десктоп): inline-кейс відкриваємо в редакторі.
  useEffect(() => {
    if (!isTauri()) return;
    let off: (() => void) | undefined;
    let stopped = false;
    void onDeepLink((p) => {
      if (p.kind === "inline") {
        const c = parseDesktopDeepLink(p.url) ?? (p.case as CaseCreate);
        useSimStore.getState().setCase(() => c);
        setLinkNote(null);
        navigate("/editor");
      } else {
        setLinkNote(`Кейс з сервера (${p.id}): відкрийте його на екрані «Сервер».`);
        navigate("/server");
      }
    })
      .then((u) => (stopped ? u() : (off = u)))
      .catch((e: unknown) => console.warn("deep link:", e));
    return () => {
      stopped = true;
      off?.();
    };
  }, []);
  return (
    <div className="flex h-full flex-col bg-app text-fg">
      <header className="flex items-center gap-4 border-b border-line bg-panel px-4 py-2">
        <a href="#/" className="text-base font-semibold">AeroTunnel</a>
        <nav className="flex gap-1" aria-label="Екрани">
          {ROUTES.map((r) => (
            <a
              key={r.path}
              href={`#${r.path}`}
              data-testid={`nav-${r.path === "/" ? "start" : r.path.slice(1)}`}
              aria-current={route === r.path ? "page" : undefined}
              className={cx("rounded-md px-2.5 py-1 text-sm", route === r.path ? "bg-raise text-fg" : "text-muted hover:text-fg")}
            >
              {r.label}
            </a>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          <AccuracyBadge kind={kind === "tauri" ? "tauri" : "wasm"} />
          <Button
            data-testid="theme-toggle"
            variant="ghost"
            aria-pressed={theme === "light"}
            title="Світла тема для презентації"
            onClick={toggle}
          >
            {theme === "dark" ? "☀ Презентація" : "☾ Темна"}
          </Button>
        </div>
      </header>
      {linkNote && <div className="border-b border-line bg-raise px-4 py-1 text-sm" data-testid="deeplink-note">{linkNote}</div>}
      <main className="min-h-0 flex-1">
        <Screen />
      </main>
    </div>
  );
}
