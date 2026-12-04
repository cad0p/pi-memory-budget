// Stack attribution shared by the preload probe and the freeze harness
// extension. A module of its own so the same frames, roots and rules decide an
// event's owner whether the probe collected it (fs, child_process, timers) or
// the harness did (pi's model runtime).

/**
 * @typedef {object} ExtRoot
 * @property {string} id owner id reported for events inside it
 * @property {string} root absolute directory (or file) prefix, its node_modules included
 */

/** @returns {string} */
export function captureStack() {
  // Raise the frame limit only while the stack is being formatted, then put
  // pi's own value back: the caller must not change how pi reports its errors.
  const prev = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try {
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = prev;
    return stack;
  } finally {
    Error.stackTraceLimit = prev;
  }
}

/** @param {string} stack @returns {{ file: string, line: number, col: number }[]} */
export function frames(stack) {
  /** @type {{ file: string, line: number, col: number }[]} */
  const out = [];
  for (const line of stack.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("at ")) continue;
    let s = t.slice(3);
    if (s.startsWith("async ")) s = s.slice(6);
    const open = s.lastIndexOf("(");
    if (open >= 0 && s.endsWith(")")) s = s.slice(open + 1, -1);
    const m = /^(.*):(\d+):(\d+)$/.exec(s);
    if (!m) {
      if (s.startsWith("node:") || s.startsWith("file:"))
        out.push({ file: s, line: 0, col: 0 });
      continue;
    }
    let file = m[1];
    if (file.startsWith("file://")) {
      try {
        file = decodeURIComponent(file.slice(7));
      } catch {
        file = file.slice(7);
      }
    }
    out.push({ file, line: Number(m[2]), col: Number(m[3]) });
  }
  return out;
}

/** @param {{ file: string, line: number, col: number } | null} f @returns {string | null} */
export function site(f) {
  if (!f) return null;
  return f.line > 0 ? `${f.file}:${f.line}:${f.col}` : f.file;
}

/** @param {string} file @param {ExtRoot[]} roots @returns {ExtRoot | null} */
export function matchRoot(file, roots) {
  for (const r of roots) {
    if (file === r.root || file.startsWith(`${r.root}/`)) return r;
  }
  return null;
}

/** @param {string} file @param {string[]} roots @returns {boolean} */
export function matchList(file, roots) {
  for (const r of roots) {
    if (file === r || file.startsWith(`${r}/`)) return true;
  }
  return false;
}

/** @param {string} file @returns {boolean} */
export function isPiFrame(file) {
  return (
    file.includes("/node_modules/@earendil-works/pi-coding-agent/") ||
    file.includes("/pi-coding-agent/dist/") ||
    file.endsWith("/dist/bundle/cli.js")
  );
}

/**
 * Builds the attribution function both collectors use. Frames are walked from
 * the innermost out: the first one inside an extension root wins (a
 * dependency's cost is its user's), then pi's own code, then node's.
 * @param {{ extRoots: ExtRoot[], piRoots: string[], nodeDir: string, ignoreFile?: string }} o
 * @returns {(stack: string) => { owner: string, callSite: string | null }}
 */
export function createAttributor(o) {
  return (stack) => {
    const files = frames(stack);
    /** @type {{ file: string, line: number, col: number } | null} */
    let firstUseful = null;
    /** @type {{ root: ExtRoot, frame: { file: string, line: number, col: number } } | null} */
    let ext = null;
    /** @type {{ kind: "pi-core" | "node", frame: { file: string, line: number, col: number } } | null} */
    let inner = null;
    for (const f of files) {
      if (o.ignoreFile && f.file === o.ignoreFile) continue;
      const root = matchRoot(f.file, o.extRoots);
      if (root) {
        ext = { root, frame: f };
        break;
      }
      if (firstUseful === null && !f.file.startsWith("node:")) firstUseful = f;
    }
    if (!ext) {
      for (const f of files) {
        if (o.ignoreFile && f.file === o.ignoreFile) continue;
        if (matchList(f.file, o.piRoots) || isPiFrame(f.file)) {
          inner = { kind: "pi-core", frame: f };
          break;
        }
        if (f.file.startsWith("node:") || f.file.startsWith(o.nodeDir)) {
          inner = { kind: "node", frame: f };
          break;
        }
      }
    }
    if (ext) return { owner: ext.root.id, callSite: site(ext.frame) };
    if (inner) return { owner: inner.kind, callSite: site(inner.frame) };
    return {
      owner: "unknown",
      callSite: firstUseful ? site(firstUseful) : null,
    };
  };
}

/** @param {string | undefined} raw @returns {ExtRoot[]} */
export function parseRoots(raw) {
  /** @type {ExtRoot[]} */
  const out = [];
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const r of parsed) {
        if (r && typeof r.id === "string" && typeof r.root === "string")
          out.push({ id: r.id, root: r.root.replace(/\/$/, "") });
      }
    }
  } catch {
    // a broken root list means everything attributes as pi-core/unknown, which
    // the report makes visible
  }
  // Longest root first: a nested extension beats the repository that holds it.
  out.sort((a, b) => b.root.length - a.root.length);
  return out;
}

/** @param {string | undefined} raw @returns {string[]} */
export function parseStringList(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((x) => typeof x === "string")
          .map((x) => x.replace(/\/$/, ""))
      : [];
  } catch {
    return [];
  }
}
