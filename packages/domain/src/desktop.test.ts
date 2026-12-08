import { describe, expect, it } from "vitest";
import { INSTALLERS, detectDesktopOs, recommendedInstaller } from "./index";

describe("detectDesktopOs", () => {
  it("userAgentData.platform має пріоритет", () => {
    expect(detectDesktopOs("Windows", "Mozilla/5.0 (Macintosh)")).toBe("windows");
    expect(detectDesktopOs("macOS", "")).toBe("macos");
    expect(detectDesktopOs("Linux", "")).toBe("linux");
  });
  it("запасний варіант — userAgent", () => {
    expect(detectDesktopOs(undefined, "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(detectDesktopOs(null, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("macos");
    expect(detectDesktopOs("", "Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
  });
  it("мобільні й невідомі -> unknown (Android UA містить Linux)", () => {
    expect(detectDesktopOs("Android", "")).toBe("unknown");
    expect(detectDesktopOs(undefined, "Mozilla/5.0 (Linux; Android 14)")).toBe("unknown");
    expect(detectDesktopOs(undefined, "Mozilla/5.0 (iPhone; CPU iPhone OS 17 like Mac OS X)")).toBe("unknown");
    expect(detectDesktopOs(undefined, undefined)).toBe("unknown");
  });
  it("рекомендований інсталятор", () => {
    expect(recommendedInstaller("windows")?.id).toBe("windows-msi");
    expect(recommendedInstaller("macos")?.id).toBe("macos-universal");
    expect(recommendedInstaller("linux")?.id).toBe("linux-appimage");
    expect(recommendedInstaller("unknown")).toBeNull();
    expect(new Set(INSTALLERS.map((i) => i.id)).size).toBe(INSTALLERS.length);
  });
});
