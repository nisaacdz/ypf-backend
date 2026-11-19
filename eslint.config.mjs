import globals from "globals";
import tseslint from "typescript-eslint";
import prettierConfig from "eslint-config-prettier";
import prettierPlugin from "eslint-plugin-prettier";
import fs from "node:fs";
import path from "node:path";

// ─── Modular-monolith boundaries ────────────────────────────────────────────
// Code outside a module may only import that module's public interface
// ("@/modules/<name>/public") or its HTTP entry ("@/modules/<name>/routes"). Inside a module, import its own files with
// relative paths. See platform-core docs §1 "Module rules".
const modulesDir = path.join(import.meta.dirname, "modules");
const moduleNames = fs.existsSync(modulesDir)
  ? fs
      .readdirSync(modulesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  : [];
const boundaryMessage =
  "Import other modules only through '@/modules/<name>/public'. Module internals are private.";
const boundaryConfigs = [
  {
    files: ["**/*.ts"],
    // Tests may reach into module internals to unit-test them.
    ignores: ["modules/**", "tests/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/modules/*/**", "!@/modules/*/public", "!@/modules/*/routes"],
              message: boundaryMessage,
            },
          ],
        },
      ],
    },
  },
  ...moduleNames.map((name) => ({
    files: [`modules/${name}/**/*.ts`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@/modules/*/**",
                "!@/modules/*/public",
                "!@/modules/*/routes",
                `!@/modules/${name}/**`,
              ],
              message: boundaryMessage,
            },
            {
              group: ["../../../modules/*/**", "../../../../modules/*/**"],
              message: boundaryMessage,
            },
          ],
        },
      ],
    },
  })),
];

export default [
  {
    ignores: ["node_modules", "dist", ".env"],
  },

  {
    rules: { ...tseslint.configs.base.rules },
  },

  ...tseslint.configs.recommended,

  {
    plugins: {
      prettier: prettierPlugin,
    },
    rules: {
      ...prettierConfig.rules,
      //"prettier/prettier": "error",
    },
  },

  {
    files: ["**/*.ts"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parserOptions: {
        project: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },

  ...boundaryConfigs,
];
