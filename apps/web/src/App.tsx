import { useEffect, useState } from "react";
import { parseCaseCreate, parseDesktopDeepLink } from "@aero-tunnel/domain";
import { checkForUpdate, isTauri, onDeepLink, type AvailableUpdate } from "@aero-tunnel/solver-backend";
import { AccuracyBadge, Button, cx, usePresentationHotkey, usePresentationStore, useSimStore, useThemeStore } from "@aero-tunnel/ui";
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
  const presentation = usePresentationStore((s) => s.on);
  const togglePresentation = usePresentationStore((s) => s.toggle);
  usePresentationHotkey();
  const Screen = SCREENS[route];
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  const [installing, setInstalling] = useState(false);

  // Тихий фоновий чек оновлень при старті десктопу; помилки ігноруються (див. checkForUpdate).
  useEffect(() => {
    if (!isTauri()) return;
    let stopped = false;
    void checkForUpdate().then((u) => {
      if (!stopped && u) setUpdate(u);
    });
    return () => {
      stopped = true;
    };
  }, []);

  // Deep link `aerotunnel://open?case=...` (лише десктоп): inline-кейс відкриваємо в редакторі.
  useEffect(() => {
    if (!isTauri()) return;
    let off: (() => void) | undefined;
    let stopped = false;
    void onDeepLink((p) => {
      if (p.kind === "inline") {
        // Посилання може сформувати будь-який сайт: кейс перевіряється структурно перед передачею в store.
        const c = parseDesktopDeepLink(p.url) ?? parseCaseCreate(p.case);
        if (!c) {
          setLinkNote("Посилання aerotunnel:// містить некоректний кейс — його не відкрито.");
          return;
        }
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
    <div className="flex h-full flex-col bg-app text-fg" data-presentation={presentation ? "true" : "false"}>
      <header className="flex items-center gap-4 border-b border-line bg-panel px-4 py-2">
        <a href="#/" data-hide-in-presentation className="text-base font-semibold">AeroTunnel</a>
        <nav data-hide-in-presentation className="flex gap-1" aria-label="Екрани">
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
          <span data-hide-in-presentation><AccuracyBadge kind={kind === "tauri" ? "tauri" : "wasm"} /></span>
          <Button
            data-testid="presentation-toggle"
            variant="ghost"
            aria-pressed={presentation}
            title="Режим презентації (P): без панелей, крупні лічильники, світла тема"
            onClick={togglePresentation}
          >
            {presentation ? "✕ Вийти з презентації" : "▶ Презентація"}
          </Button>
          <Button
            data-hide-in-presentation
            data-testid="theme-toggle"
            variant="ghost"
            aria-pressed={theme === "light"}
            title="Світла тема для презентації"
            onClick={toggle}
          >
            {theme === "dark" ? "☀ Світла" : "☾ Темна"}
          </Button>
        </div>
      </header>
      {update && (
        <div className="flex items-center gap-3 border-b border-line bg-raise px-4 py-1 text-sm" role="status" data-testid="update-available">
          <span>Доступна нова версія {update.version}.</span>
          <Button
            data-testid="update-install"
            disabled={installing}
            onClick={() => {
              setInstalling(true);
              update.install().catch((e: unknown) => {
                console.warn("update:", e);
                setInstalling(false);
              });
            }}
          >
            {installing ? "Оновлення…" : "Оновити застосунок"}
          </Button>
          <Button variant="ghost" onClick={() => setUpdate(null)}>Пізніше</Button>
        </div>
      )}
      {linkNote && <div className="border-b border-line bg-raise px-4 py-1 text-sm" data-testid="deeplink-note">{linkNote}</div>}
      <main className="min-h-0 flex-1">
        <Screen />
      </main>
    </div>
  );
}
