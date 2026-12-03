import type { LSPServerInfo } from "@/lsp/types.js";

export const TypeScriptServer: LSPServerInfo = {
  id: "typescript",
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  command: ["typescript-language-server", "--stdio"],
  initialization: {
    preferences: {
      includeInlayParameterNameHints: "all",
      includeInlayFunctionParameterTypeHints: true,
    },
  },
  installPackages: ["typescript-language-server", "typescript"],
};
