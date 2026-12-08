import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**", "**/dist/**", "**/target/**", "**/.venv/**", "crates/**", "server/**", "apps/desktop/**",
      "apps/web/src/wasm/pkg/**", "packages/api-client/src/schema.d.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    files: ["**/*.{js,mjs}"],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // Інваріант: domain — чистий TS без three/react/tauri/DOM.
    files: ["packages/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["three", "three/*", "react", "react-dom", "react-dom/*", "@tauri-apps/*"] }],
      "no-restricted-globals": ["error", "window", "document", "navigator", "indexedDB", "localStorage", "fetch"],
    },
  },
  {
    // UI/Store не імпортують ядро напряму — лише через SolverBackend.
    files: ["apps/web/src/**", "packages/ui/src/**"],
    rules: { "no-restricted-imports": ["error", { patterns: ["@aero-tunnel/wasm-pkg", "**/wasm/pkg/*"] }] },
  },
);
