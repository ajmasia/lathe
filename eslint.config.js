import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import tseslint from "typescript-eslint";

/** A blank line after the shebang: no stock rule covers it. */
const blankAfterShebang = {
  meta: { type: "layout", fixable: "whitespace", messages: { missing: "Leave a blank line after the shebang." } },
  create(context) {
    return {
      Program() {
        const text = context.sourceCode.getText();
        const match = /^#![^\r\n]*(\r?\n)(?!\r?\n)/.exec(text);

        if (match && match[0].length < text.length) {
          context.report({
            loc: { line: 1, column: 0 },
            messageId: "missing",
            fix: (fixer) => fixer.insertTextAfterRange([0, match[0].length], match[1]),
          });
        }
      },
    };
  },
};

// Declarations, exported or not, and TypeScript types: each group is a block.
const declarations = ["const", "let", "var", "export", "type", "interface"];

export default tseslint.config({ ignores: ["node_modules/", "coverage/"] }, js.configs.recommended, ...tseslint.configs.recommended, {
  plugins: { "@stylistic": stylistic, lathe: { rules: { "blank-after-shebang": blankAfterShebang } } },
  languageOptions: {
    globals: { process: "readonly", console: "readonly", URL: "readonly", setTimeout: "readonly" },
  },
  rules: {
    "lathe/blank-after-shebang": "error",
    // Code in logical blocks: later entries win for the pairs they match.
    "@stylistic/padding-line-between-statements": [
      "error",
      { blankLine: "always", prev: "import", next: "*" },
      { blankLine: "any", prev: "import", next: "import" },
      { blankLine: "always", prev: "*", next: declarations },
      { blankLine: "always", prev: declarations, next: "*" },
      { blankLine: "any", prev: declarations, next: declarations },
      { blankLine: "always", prev: "*", next: ["block-like", "if", "return", "throw"] },
      { blankLine: "always", prev: ["block-like", "if"], next: "*" },
    ],
  },
});
