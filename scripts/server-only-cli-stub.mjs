import Module from "node:module";

// Explicit standalone server-side CLI entry points may import modules marked
// "server-only" outside the Next.js runtime. This shim is loaded only by the
// dedicated npm CLI command and its subprocess test; application bundles and
// request handlers never load it.
const originalLoad = Module._load;

Module._load = function loadServerOnlyForExplicitCli(request, parent, isMain) {
  if (request === "server-only") return {};
  return originalLoad.call(this, request, parent, isMain);
};
