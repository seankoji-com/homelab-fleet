import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: [".state/**", ".saas/**", ".vercel/**"] },
  js.configs.recommended,
  {
    files: ["tests/**/*.js"],
    rules: {
      // Fixtures omit fields by destructuring them away from the rest.
      "no-unused-vars": ["error", { ignoreRestSiblings: true }],
    },
  },
  {
    // These input validators explicitly match ASCII control characters.
    files: [
      "saas/collector/relay-collector.mjs",
      "saas/observations.mjs",
      "saas/server.mjs",
    ],
    rules: { "no-control-regex": "off" },
  },
  {
    files: ["**/*.mjs", "api/**/*.js", "lib/**/*.js", "tests/**/*.js"],
    languageOptions: { globals: globals.nodeBuiltin },
  },
  {
    files: ["saas/app.js", "tests/display.mjs", "tests/saas-ui.mjs"],
    languageOptions: { globals: globals.browser },
  },
  {
    // Loaded by /art.js before the onload callback runs.
    files: ["saas/app.js"],
    languageOptions: { globals: { drawMachine: "readonly" } },
  },
  {
    files: ["tests/saas-ui.mjs"],
    languageOptions: {
      globals: {
        data: "readonly",
        loadHistory: "readonly",
        past: "readonly",
        refresh: "readonly",
      },
    },
  },
  {
    // Page functions called inside Playwright's evaluate callbacks.
    files: ["tests/display.mjs"],
    languageOptions: {
      globals: {
        drawMachine: "readonly",
        hardware: "readonly",
        ownMachine: "readonly",
        runnerTags: "readonly",
      },
    },
  },
];
