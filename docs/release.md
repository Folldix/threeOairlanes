# Випуск десктопної версії

Реліз запускається тегом: `git tag v0.1.0 && git push origin v0.1.0` (workflow `.github/workflows/release-desktop.yml`).
Створюється **draft** GitHub Release з інсталяторами (Windows MSI+NSIS, macOS universal DMG, Linux AppImage+deb),
підписаними артефактами оновлень (`*.sig`) і `latest.json`. Опублікуйте draft вручну після перевірки.

## Одноразове налаштування (вручну)

1. Згенерувати ключ підпису оновлень (приватний ключ НЕ комітити):
   `pnpm tauri signer generate -w ~/.tauri/aerotunnel.key`
2. Публічний ключ (вміст `.key.pub`) вставити в `apps/desktop/src-tauri/tauri.conf.json` -> `plugins.updater.pubkey`
   замість `REPLACE_WITH_PUBLIC_KEY_FROM_pnpm_tauri_signer_generate`. Workflow падає, поки там плейсхолдер.
3. GitHub -> Settings -> Secrets and variables -> Actions:

| Назва | Тип | Обов'язково | Призначення |
|---|---|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | secret | так | вміст приватного ключа (або шлях) |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | secret | якщо ключ із паролем | пароль ключа |
| `AERO_API_HOST` | variable | ні | хост API (напр. `api.example.com`) для CSP `connect-src`; замінює `api.aerotunnel.example` |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | secret | ні | підпис і нотаризація macOS (без них DMG непідписаний, Gatekeeper попереджає) |
| сертифікат Windows (Authenticode) | — | ні | не підключено; без нього SmartScreen покаже попередження. Налаштовується через `bundle.windows.signCommand`/`certificateThumbprint` у `tauri.conf.json` |

4. Репозиторій оновлень: endpoint у `plugins.updater.endpoints` вказує на
   `https://github.com/Folldix/threeOairlanes/releases/latest/download/latest.json` (змініть при перенесенні репозиторію).
   `latest/download` бачить лише **опублікований** (не draft) реліз.

## Локальна збірка

`createUpdaterArtifacts: true` вимагає ключ: `TAURI_SIGNING_PRIVATE_KEY=... pnpm tauri build`.
Іконки в `icons/` — заглушки (`icon.icns` зібрано з `icon.png`); замініть на фірмові через `tauri icon <png ≥1024>`.

## Оновлювач

`tauri-plugin-updater` реєструється лише в release-збірках (у dev `pubkey` може бути плейсхолдером, і плагін не запускається).
Capability `updater:default`. Фронтенд при старті тихо перевіряє оновлення (`checkForUpdate`, динамічний імпорт `@tauri-apps/plugin-updater`) і показує банер `update-available` з кнопкою `update-install` (downloadAndInstall + relaunch через `plugin-process`). Права мінімальні: `updater:allow-check`, `updater:allow-download-and-install`, `process:allow-restart`; помилки (dev, офлайн) ігноруються.

## CSP

Задана в `tauri.conf.json` (`app.security.csp`; для `tauri dev` — окремий `devCsp` з localhost:5173/8000 і `'unsafe-inline'`).
Tauri сам додає nonce/hash до власних inline-скриптів і `<style>`. Запити оновлювача йдуть із Rust, тому в `connect-src` не потрібні.
