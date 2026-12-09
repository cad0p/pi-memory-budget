// One module, imported from seven importing edges: the shape a real
// "type": "module" dependency has under jiti, which delegates each edge to a
// native import() without caching the edge. It must count as ONE evaluation.
globalThis.__fxEsmDepEvals = (globalThis.__fxEsmDepEvals ?? 0) + 1;

export const marker = "fx-esm-dep";
