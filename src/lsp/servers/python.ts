import type { LSPServerInfo } from "@/lsp/types.js";

export const PythonServer: LSPServerInfo = {
  id: "python",
  extensions: [".py", ".pyi"],
  command: ["pyright-langserver", "--stdio"],
  initialization: {
    python: {
      analysis: {
        typeCheckingMode: "basic",
        autoSearchPaths: true,
        useLibraryCodeForTypes: true,
      },
    },
  },
  installPackages: ["pyright"],
};
