// @ts-check
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import importPlugin from "eslint-plugin-import";
import jsxA11y from "eslint-plugin-jsx-a11y";
import globals from "globals";
import { config, configs as tsConfigs } from "typescript-eslint";

// #609: lint chạy theo package, cwd là thư mục package chứ không phải gốc repo. Resolver typescript glob `project`
// theo cwd (và không nhận glob tuyệt đối), nên liệt kê sẵn tsconfig của {apps,packages}/* bằng đường dẫn tuyệt đối.
const ROOT = import.meta.dirname;
const RESOLVER_PROJECTS = [
  join(ROOT, "tsconfig.json"),
  ...["apps", "packages"].flatMap((dir) =>
    readdirSync(join(ROOT, dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(ROOT, dir, entry.name, "tsconfig.json"))
      .filter((file) => existsSync(file)),
  ),
];

// #609: vòng import dài nhất (số bước import) mà `import/no-cycle` dò. Vòng hay gặp là hai module gọi lẫn nhau hoặc
// barrel `index.ts` ↔ file con (2–3 bước); 8 bước vẫn đủ cho chuỗi barrel lồng nhau (page → feature/index →
// component → hook → lib/index → …). Đo ở web: giới hạn này gần như không giảm bộ nhớ (maxDepth 2: 4.7 GB, 8: 4.9 GB
// RSS trên macOS), vì luật vẫn phải đọc export của mọi file được import; nó chỉ chặn việc duyệt cây import quá sâu.
const MAX_CYCLE_DEPTH = 8;

export default config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/storybook-static/**",
      "**/test-results/**",
      "**/playwright-report/**",
      // Next.js tự sinh lại file này ("should not be edited"); nó import `.next/types/*` chỉ có sau `next dev` /
      // `next build`, nên CI (chưa build) không resolve được. Không lint file sinh tự động.
      "apps/web/next-env.d.ts",
    ],
  },
  js.configs.recommended,
  ...tsConfigs.strictTypeChecked,
  ...tsConfigs.stylisticTypeChecked,
  importPlugin.flatConfigs.recommended,
  importPlugin.flatConfigs.typescript,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
      parserOptions: {
        projectService: { allowDefaultProject: ["*.mjs"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    settings: {
      "import/resolver": {
        typescript: {
          project: RESOLVER_PROJECTS,
          noWarnOnMultipleProjects: true,
        },
      },
    },
    rules: {
      // C2: dữ liệu ngoài đi qua zod, không ép kiểu; switch phải exhaustive.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/only-throw-error": "error",
      // C16: sắp xếp import, cấm import vòng.
      // #609: không đi vào node_modules (`ignoreExternal`) và chỉ dò vòng dài tối đa MAX_CYCLE_DEPTH bước import, để
      // lint web không giữ đồ thị import của cả dependency trong bộ nhớ. Xem lý do chọn số ở MAX_CYCLE_DEPTH.
      "import/no-cycle": ["error", { maxDepth: MAX_CYCLE_DEPTH, ignoreExternal: true }],
      "import/order": [
        "error",
        {
          groups: ["builtin", "external", "internal", "parent", "sibling", "index"],
          "newlines-between": "always",
          alphabetize: { order: "asc", caseInsensitive: true },
        },
      ],
    },
  },
  {
    // Code trình duyệt: chunk tĩnh ai cũng tải được, nên không được kéo logic chiến lược, engine đề xuất hay package
    // chỉ chạy ở server vào bundle. Chỉ dùng `@drift/strategies/client` (schema, mặc định, hàm hiển thị thuần).
    files: ["apps/web/**/*.{ts,tsx}", "packages/ui/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@drift/strategies",
              message:
                "Browser code must import @drift/strategies/client: the root entry ships strategy step logic.",
            },
            {
              name: "@drift/shared",
              importNames: ["RECO_CONFIG", "recommend", "aiParameters", "paramsFor"],
              message:
                "Recommendation engine rules and thresholds stay on the server; use a dedicated constant (e.g. RECO_RECURRING).",
            },
            {
              // #221: snapshot tín hiệu Volume Farm (tên thành phần là marker của check:bundle), chỉ cho server / trang team.
              name: "@drift/shared/vb-signal",
              message:
                "The Volume Farm signal snapshot is server-only: its field names are strategy internals (check:bundle).",
            },
            {
              // #230: snapshot báo giá Market Making, chỉ cho server / trang team.
              name: "@drift/shared/mm-quote",
              message:
                "The Market Making quote snapshot is server-only: its field names are strategy internals (check:bundle).",
            },
          ],
          patterns: [
            {
              group: [
                "@drift/db",
                "@drift/db/*",
                "@drift/sodex",
                "@drift/sodex/*",
                "@drift/sodex-reconcile",
                "@drift/sodex-reconcile/*",
                "@drift/runtime",
                "@drift/runtime/*",
                "@drift/hyperliquid",
                "@drift/hyperliquid/*",
              ],
              message: "Server-only package; not allowed in browser code.",
            },
            {
              group: ["@drift/strategies/*", "!@drift/strategies/client"],
              message: "Browser code may only import @drift/strategies/client.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/*.tsx", "**/*.jsx"],
    ...jsxA11y.flatConfigs.strict,
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    ...tsConfigs.disableTypeChecked,
  },
  prettier,
);
