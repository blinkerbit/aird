import path from "node:path";
import { fileURLToPath } from "node:url";
import globals from "globals";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";
import airdWeb from "./scripts/eslint-plugin-aird-web.mjs";

// ---------------------------------------------------------------------------
// New web app (web/): strict TypeScript plus the rules in web/README.md.
// ---------------------------------------------------------------------------
const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
const webFiles = ["web/src/**/*.{ts,tsx}", "web/tests/**/*.{ts,tsx}"];
const e2eDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "e2e");
const e2eFiles = ["e2e/**/*.ts"];

/** Syntax banned in web/. Each group can be lifted for one folder below. */
const webBans = {
  html: [
    {
      selector: "AssignmentExpression[left.property.name=/^(innerHTML|outerHTML)$/]",
      message: "No innerHTML. Render with Preact; mail HTML goes through lib/sanitize.",
    },
    {
      selector: "CallExpression[callee.property.name='insertAdjacentHTML']",
      message: "No insertAdjacentHTML. Render with Preact.",
    },
    {
      selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
      message: "Only lib/sanitize may inject HTML.",
    },
  ],
  dateInputs: [
    {
      selector: "JSXAttribute[name.name='type'][value.value=/^(date|time|datetime-local|month|week)$/]",
      message: "Use the kit date/time picker, not a native date input.",
    },
  ],
  hex: [
    {
      selector: "Literal[value=/^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/]",
      message: "Use theme tokens (Tailwind/daisyUI classes or CSS variables), not hex colours.",
    },
  ],
  animate: [
    {
      selector: "CallExpression[callee.property.name='animate']",
      message: "Use kit/motion for animation.",
    },
  ],
  socket: [
    {
      selector: "NewExpression[callee.name=/^(WebSocket|EventSource)$/]",
      message: "Only the engine opens sockets.",
    },
  ],
};
const webSyntax = (...lifted) => [
  "error",
  ...Object.entries(webBans)
    .filter(([group]) => !lifted.includes(group))
    .flatMap(([, entries]) => entries),
];

const webConfigs = [
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({ ...config, files: webFiles })),
  { ...sonarjs.configs.recommended, files: webFiles },
  {
    files: webFiles,
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: webDir },
      globals: { ...globals.browser, ...globals.es2021 },
    },
    plugins: { "aird-web": airdWeb },
    rules: {
      "aird-web/boundaries": "error",
      "no-restricted-syntax": webSyntax(),
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: "Use the engine (engine/http), not fetch." },
        { name: "indexedDB", message: "Only engine/ and lib/storage touch IndexedDB." },
        { name: "localStorage", message: "Use lib/storage." },
        { name: "sessionStorage", message: "Use lib/storage." },
        { name: "alert", message: "Use the kit dialog or a toast." },
        { name: "confirm", message: "Use the kit dialog." },
        { name: "prompt", message: "Use the kit dialog." },
      ],
      "no-restricted-properties": [
        "error",
        { object: "document", property: "cookie", message: "Only engine/ reads cookies." },
        { object: "window", property: "localStorage", message: "Use lib/storage." },
        { object: "window", property: "sessionStorage", message: "Use lib/storage." },
        { object: "window", property: "indexedDB", message: "Only engine/ and lib/storage touch IndexedDB." },
        { object: "window", property: "fetch", message: "Use the engine (engine/http)." },
        { object: "globalThis", property: "fetch", message: "Use the engine (engine/http)." },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
  {
    files: ["web/src/engine/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-globals": "off",
      "no-restricted-properties": "off",
      "no-restricted-syntax": webSyntax("socket"),
    },
  },
  {
    files: ["web/src/lib/storage/**/*.{ts,tsx}"],
    rules: { "no-restricted-globals": "off", "no-restricted-properties": "off" },
  },
  {
    files: ["web/src/lib/sanitize/**/*.{ts,tsx}"],
    rules: { "no-restricted-syntax": webSyntax("html") },
  },
  {
    files: ["web/src/kit/motion/**/*.{ts,tsx}"],
    rules: { "no-restricted-syntax": webSyntax("animate") },
  },
  {
    files: ["web/src/kit/tokens/**/*.{ts,tsx}"],
    rules: { "no-restricted-syntax": webSyntax("hex") },
  },
  {
    files: ["web/tests/**/*.{ts,tsx}", "web/src/**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-globals": "off",
      "no-restricted-properties": "off",
      "no-restricted-syntax": "off",
      // Testing Library's act() is thenable but usually needn't be awaited,
      // and test harness components don't need read-only props.
      "@typescript-eslint/no-floating-promises": "off",
      "sonarjs/prefer-read-only-props": "off",
    },
  },
];

/** Playwright specs and the staging helpers: Node code driving a browser. */
const e2eConfigs = [
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({ ...config, files: e2eFiles })),
  { ...sonarjs.configs.recommended, files: e2eFiles },
  {
    files: e2eFiles,
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: e2eDir },
      // page.evaluate() callbacks run in the browser.
      globals: { ...globals.node, ...globals.browser, ...globals.es2021 },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Playwright fixtures destructure ({ page }) => …; benchmarks print results.
      "no-empty-pattern": "off",
      "no-console": "off",
      // Specs skip when the staging kit or a service isn't there; helpers run
      // docker and sudo from PATH; benchmarks may jitter with Math.random.
      "sonarjs/no-skipped-tests": "off",
      "sonarjs/no-os-command-from-path": "off",
      "sonarjs/pseudo-random": "off",
      // Shown, not blocking: harness code may be long-winded.
      "sonarjs/cognitive-complexity": "warn",
      "sonarjs/no-nested-assignment": "warn",
    },
  },
];

/** ES-module sources under static/js; everything else is a classic script. */
export default [
  {
    ignores: [
      "node_modules/**",
      "aird/static/css/**",
      "aird/static/js/vendor/**",
      "aird/static/js/share/app.js",
      "aird/static/js/browse/app.bundle.js",
      "aird/static/js/pages/dist/**",
      "aird/static/app/**",
      "web/src/**/*.generated.ts",
      "test-results/**",
      "playwright-report/**",
    ],
  },
  {
    ...sonarjs.configs.recommended,
    files: [
      "aird/static/js/share/src/**/*.js",
      "aird/static/js/core/**/*.js",
      "aird/static/js/browse/**/*.js",
      "aird/static/js/onedrive-fe/**/*.js",
      "aird/static/js/chat-attach.js",
      "aird/static/js/pages/chat.js",
      "aird/static/js/pages/p2p-page.js",
      "aird/static/js/pages/super-search.js",
      "aird/static/js/common/command-palette.js",
      "aird/static/js/pwa.js",
      "aird/static/js/webauthn.js",
      "aird/static/js/components/folder-picker.js",
      "aird/static/js/chat-ws.js",
      "aird/static/js/chat-notify.js",
      "aird/static/js/chat-dock.js",
      "aird/static/js/chat-calls.js",
      "aird/static/js/chat-e2e.js",
      "aird/static/js/chat-secret.js",
      "aird/static/js/chat-key-backup.js",
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.es2021,
        AirdCore: "readonly",
      },
    },
    rules: {
      ...sonarjs.configs.recommended.rules,
      "no-console": "off",
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-undef": "error",
    },
  },
  {
    ...sonarjs.configs.recommended,
    files: ["aird/static/js/**/*.js"],
    ignores: [
      "aird/static/js/share/src/**",
      "aird/static/js/core/**",
      "aird/static/js/browse/**",
      "aird/static/js/onedrive-fe/**",
      "aird/static/js/chat-attach.js",
      "aird/static/js/pages/chat.js",
      "aird/static/js/pages/p2p-page.js",
      "aird/static/js/pages/super-search.js",
      "aird/static/js/common/command-palette.js",
      "aird/static/js/pwa.js",
      "aird/static/js/webauthn.js",
      "aird/static/js/components/folder-picker.js",
      "aird/static/js/chat-ws.js",
      "aird/static/js/chat-notify.js",
      "aird/static/js/chat-dock.js",
      "aird/static/js/chat-calls.js",
      "aird/static/js/chat-e2e.js",
      "aird/static/js/chat-secret.js",
      "aird/static/js/chat-key-backup.js",
      "aird/static/js/gitlab.js",
      "aird/static/js/gitlab-boot.js",
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.es2021,
        AirdQRCode: "readonly",
        AirdCore: "readonly",
        AirdFolderPicker: "readonly",
        importScripts: "readonly",
        fflate: "readonly",
      },
    },
    rules: {
      ...sonarjs.configs.recommended.rules,
      "no-console": "off",
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-undef": "error",
      // Classic scripts still carry this debt. New modules above stay at error.
      "sonarjs/no-ignored-exceptions": "warn",
      "sonarjs/no-nested-functions": "warn",
      "sonarjs/cognitive-complexity": "warn",
      "sonarjs/no-nested-conditional": "warn",
      "sonarjs/slow-regex": "warn",
      "sonarjs/super-linear-regex": "warn",
      "sonarjs/no-nested-template-literals": "warn",
      "sonarjs/no-hardcoded-secrets": "warn",
      "sonarjs/no-all-duplicated-branches": "warn",
    },
  },
  {
    ...sonarjs.configs.recommended,
    files: [
      "aird/static/js/gitlab.js",
      "aird/static/js/gitlab-boot.js",
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.es2021,
        AirdCore: "readonly",
      },
    },
    rules: {
      ...sonarjs.configs.recommended.rules,
      "no-console": "off",
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-undef": "error",
      "sonarjs/no-ignored-exceptions": "warn",
      "sonarjs/no-nested-functions": "warn",
      "sonarjs/cognitive-complexity": "warn",
      "sonarjs/no-hardcoded-secrets": "warn",
    },
  },
  {
    files: [
      "aird/static/js/common/command-palette.js",
      "aird/static/js/pwa.js",
      "aird/static/js/webauthn.js",
      "aird/static/js/components/folder-picker.js",
      "aird/static/js/chat-ws.js",
      "aird/static/js/chat-notify.js",
      "aird/static/js/chat-dock.js",
      "aird/static/js/chat-calls.js",
      "aird/static/js/chat-e2e.js",
      "aird/static/js/chat-secret.js",
      "aird/static/js/chat-key-backup.js",
    ],
    rules: {
      "sonarjs/no-ignored-exceptions": "warn",
      "sonarjs/no-nested-functions": "warn",
      "sonarjs/cognitive-complexity": "warn",
      "sonarjs/no-nested-conditional": "warn",
      "sonarjs/slow-regex": "warn",
      "sonarjs/super-linear-regex": "warn",
      "sonarjs/no-nested-template-literals": "warn",
      "sonarjs/no-hardcoded-secrets": "warn",
      "sonarjs/no-all-duplicated-branches": "warn",
      "sonarjs/no-duplicated-branches": "warn",
      "sonarjs/void-use": "warn",
    },
  },
  ...webConfigs,
  ...e2eConfigs,
];
