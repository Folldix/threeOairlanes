import { useMemo } from "react";
import { INSTALLERS, detectDesktopOs, recommendedInstaller, type DesktopOs } from "@aero-tunnel/domain";
import { Alert, Panel, cx } from "@aero-tunnel/ui";

/** Релізи репозиторію (`git remote origin`); `VITE_DESKTOP_RELEASES_URL` перевизначає при деплої. */
const RELEASES_URL =
  (import.meta.env["VITE_DESKTOP_RELEASES_URL"] as string | undefined) ?? "https://github.com/Folldix/threeOairlanes/releases/latest";

const OS_LABEL: Record<DesktopOs, string> = { windows: "Windows", macos: "macOS", linux: "Linux", unknown: "невідома система" };

function detectOs(): DesktopOs {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return detectDesktopOs(nav.userAgentData?.platform, nav.userAgent);
}

export function DesktopScreen() {
  const os = useMemo(() => detectOs(), []);
  const rec = recommendedInstaller(os);
  return (
    <div className="mx-auto flex h-full max-w-3xl flex-col gap-5 overflow-y-auto p-6" data-testid="desktop-page">
      <h1 className="text-2xl font-semibold">AeroTunnel для комп'ютера</h1>
      <p className="text-sm text-muted">
        Те саме LBM-ядро (Rust + wgpu), але нативно в окремому потоці: більші сітки (обмеження браузера не діють), вища швидкість (MLUPS), відкриття кейсів через <code>aerotunnel://</code>.
      </p>

      <section className="flex flex-col gap-2 rounded-lg border border-accent/60 bg-panel p-4" data-testid="download-recommended" data-os={os}>
        <div className="text-xs uppercase tracking-wide text-muted">Рекомендовано для вашої системи: {OS_LABEL[os]}</div>
        {rec ? (
          <>
            <div className="text-lg font-medium">{rec.label}{rec.note ? <span className="ml-2 text-sm text-muted">({rec.note})</span> : null}</div>
            <a
              data-testid="download-recommended-link"
              className="self-start rounded-md bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
              href={RELEASES_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              Завантажити з GitHub Releases
            </a>
            <div className="text-xs text-muted">На сторінці релізу оберіть файл <code>*{rec.artifact}</code>.</div>
          </>
        ) : (
          <div className="text-sm">
            Десктопна версія доступна для Windows, macOS і Linux. З цього пристрою обрати збірку неможливо — відкрийте сторінку з комп'ютера або перегляньте всі файли:{" "}
            <a className="underline" href={RELEASES_URL} target="_blank" rel="noreferrer noopener">GitHub Releases</a>.
          </div>
        )}
      </section>

      <div className="grid gap-2 sm:grid-cols-2" data-testid="download-list">
        {INSTALLERS.map((i) => (
          <a
            key={i.id}
            href={RELEASES_URL}
            target="_blank"
            rel="noreferrer noopener"
            data-testid={`download-${i.id}`}
            data-os={i.os}
            data-recommended={rec?.id === i.id ? "true" : "false"}
            className={cx(
              "flex items-center justify-between gap-2 rounded-lg border bg-panel p-2.5 text-sm hover:brightness-110",
              i.os === os ? "border-accent/70" : "border-line",
            )}
          >
            <span>{i.label}</span>
            <span className="text-xs text-muted">{i.note ?? ""}</span>
          </a>
        ))}
      </div>

      <Alert kind="warning" testId="unsigned-note">
        Збірки поки що не підписані сертифікатами розробника (Authenticode / Apple Developer ID), тому ОС показує попередження при першому запуску. Це очікувано; перевірити цілісність можна за контрольними сумами та вихідним кодом у репозиторії. Встановлюйте лише файли з офіційної сторінки релізів.
      </Alert>

      <Panel title="Windows: SmartScreen" testId="help-windows">
        <p className="text-sm">
          Якщо з'явилося «Windows захистила ваш ПК»: натисніть <b>«Докладніше»</b>, потім <b>«Все одно запустити»</b>.
        </p>
      </Panel>
      <Panel title="macOS: Gatekeeper" testId="help-macos">
        <p className="text-sm">
          Перетягніть програму до «Програм», потім <b>правий клік → «Відкрити»</b> і підтвердьте. Або зніміть карантин у терміналі:
        </p>
        <pre className="overflow-x-auto rounded bg-raise p-2 text-xs"><code>xattr -dr com.apple.quarantine /Applications/AeroTunnel.app</code></pre>
      </Panel>
      <Panel title="Linux">
        <p className="text-sm">
          AppImage: <code>chmod +x AeroTunnel*.AppImage &amp;&amp; ./AeroTunnel*.AppImage</code>. Для <code>.deb</code>: <code>sudo apt install ./AeroTunnel*.deb</code>.
        </p>
      </Panel>

      <Panel title="Чому десктоп">
        <ul className="list-disc pl-5 text-sm">
          <li>Сітки «Висока» і «Дуже висока» без обмежень браузера.</li>
          <li>Повна швидкість GPU (без накладних витрат WebGPU у браузері).</li>
          <li>Відкриття кейсу з веб-редактора: посилання <code>aerotunnel://open?case=…</code>.</li>
        </ul>
      </Panel>
      <Panel title="Системні вимоги">
        <ul className="list-disc pl-5 text-sm">
          <li>GPU з підтримкою Vulkan / Metal / DirectX 12.</li>
          <li>≥ 4 ГіБ відеопам'яті для сітки «Висока».</li>
        </ul>
      </Panel>
      <div className="text-xs text-muted">Потрібен лише швидкий результат? <a className="underline" href="#/editor">Повернутися до браузерного редактора</a>.</div>
    </div>
  );
}
