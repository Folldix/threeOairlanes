/** Визначення ОС для сторінки завантаження. Чиста функція: рядки передає викликач (без `navigator`). */
export type DesktopOs = "windows" | "macos" | "linux" | "unknown";

/**
 * `platformHint` — `navigator.userAgentData?.platform` ("Windows" | "macOS" | "Linux" | "Android" | ...);
 * `userAgent` — запасний варіант. Мобільні (Android/iOS) -> "unknown": десктопної збірки для них немає.
 */
export function detectDesktopOs(platformHint: string | null | undefined, userAgent: string | null | undefined): DesktopOs {
  const hint = (platformHint ?? "").toLowerCase();
  const ua = (userAgent ?? "").toLowerCase();
  const from = (s: string): DesktopOs | null => {
    if (!s) return null;
    if (/android|iphone|ipad|ipod|ios/.test(s)) return "unknown";
    if (/\bwin/.test(s)) return "windows";
    if (s.includes("mac")) return "macos";
    if (s.includes("linux") || s.includes("x11") || s.includes("cros")) return "linux";
    return null;
  };
  return from(hint) ?? from(ua) ?? "unknown";
}

export interface InstallerOption {
  id: string;
  os: Exclude<DesktopOs, "unknown">;
  label: string;
  /** Розширення/тип артефакту в GitHub Releases. */
  artifact: string;
  note?: string;
}

/** Інсталятори Tauri 2 (див. `bundle.targets`); імена файлів містять версію -> посилання веде на сторінку релізу. */
export const INSTALLERS: readonly InstallerOption[] = [
  { id: "windows-msi", os: "windows", label: "Windows — MSI", artifact: ".msi", note: "x64" },
  { id: "windows-nsis", os: "windows", label: "Windows — NSIS (setup.exe)", artifact: "-setup.exe", note: "x64" },
  { id: "macos-universal", os: "macos", label: "macOS — DMG (universal)", artifact: "_universal.dmg", note: "Apple Silicon + Intel" },
  { id: "macos-arm", os: "macos", label: "macOS — DMG (Apple Silicon)", artifact: "_aarch64.dmg" },
  { id: "macos-x64", os: "macos", label: "macOS — DMG (Intel)", artifact: "_x64.dmg" },
  { id: "linux-appimage", os: "linux", label: "Linux — AppImage", artifact: "_amd64.AppImage", note: "x64" },
  { id: "linux-deb", os: "linux", label: "Linux — .deb", artifact: "_amd64.deb", note: "Debian/Ubuntu" },
];

/** Рекомендований інсталятор для ОС. */
export function recommendedInstaller(os: DesktopOs): InstallerOption | null {
  const pick: Record<Exclude<DesktopOs, "unknown">, string> = {
    windows: "windows-msi",
    macos: "macos-universal",
    linux: "linux-appimage",
  };
  if (os === "unknown") return null;
  return INSTALLERS.find((i) => i.id === pick[os]) ?? null;
}
