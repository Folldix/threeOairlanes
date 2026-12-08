import { AccuracyBadge, Button, cx, useSimStore, useThemeStore } from "@aero-tunnel/ui";
import { ROUTES, useRoute, type Route } from "./router";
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
      <main className="min-h-0 flex-1">
        <Screen />
      </main>
    </div>
  );
}
