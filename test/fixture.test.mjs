import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseSessionEntries,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  ensureFixture,
  fixturePath,
  mulberry32,
  writeFixture,
} from "../src/fixture.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-fixture-test-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/** @param {string} f */
const sha = (f) =>
  crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

/**
 * Parse a fixture and compute its final leaf-to-root branch independently of
 * the generator's own bookkeeping.
 * @param {string} f
 */
function readTree(f) {
  const lines = fs.readFileSync(f, "utf8").split("\n");
  assert.equal(lines.pop(), "", "file ends with a newline");
  const entries = lines.map((l) => JSON.parse(l));
  const [header, ...rest] = entries;
  const byId = new Map(rest.map((e) => [e.id, e]));
  /** @type {Map<string, { start: number, end: number }>} */
  const positions = new Map();
  let offset = 0;
  for (const line of lines) {
    const n = Buffer.byteLength(`${line}\n`);
    const e = JSON.parse(line);
    if (typeof e.id === "string")
      positions.set(e.id, { start: offset, end: offset + n });
    offset += n;
  }
  /** @type {string[]} leaf-to-root */
  const active = [];
  let cursor = rest.at(-1)?.id ?? null;
  while (cursor !== null) {
    active.push(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return {
    header,
    rest,
    byId,
    positions,
    totalBytes: offset,
    activeIds: new Set(active),
  };
}

test("mulberry32 is deterministic and in [0,1)", () => {
  const a = mulberry32(7);
  const b = mulberry32(7);
  for (let i = 0; i < 100; i++) {
    const x = a();
    assert.equal(x, b());
    assert.ok(x >= 0 && x < 1);
  }
  assert.notEqual(mulberry32(1)(), mulberry32(2)());
});

test("fixture follows pi's session format (v3 header, tree, entry types)", () => {
  const f = path.join(dir, "format.jsonl");
  const st = writeFixture(f, { mb: 8, seed: 3 });
  const lines = fs.readFileSync(f, "utf8").split("\n");
  assert.equal(lines.pop(), "", "file ends with a newline");
  const entries = lines.map((l) => JSON.parse(l));

  const [header, ...rest] = entries;
  assert.equal(header.type, "session");
  assert.equal(header.version, 3);
  assert.match(header.id, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.ok(
    fs.existsSync(header.cwd),
    "header cwd exists (pi refuses a missing stored cwd)",
  );
  assert.ok(!Number.isNaN(Date.parse(header.timestamp)));
  assert.equal(header.parentId, undefined, "header has no tree fields");

  assert.equal(rest.length, st.entries);
  const ids = new Set();
  const calls = new Map();
  /** @type {Record<string, number>} */
  const types = {};
  let roots = 0;
  const children = new Map();
  for (const e of rest) {
    assert.match(e.id, /^[0-9a-f]{8}$/);
    assert.ok(!ids.has(e.id), "unique ids");
    if (e.parentId === null) roots++;
    else assert.ok(ids.has(e.parentId), "parentId points at an earlier entry");
    children.set(e.parentId, (children.get(e.parentId) ?? 0) + 1);
    ids.add(e.id);
    assert.ok(!Number.isNaN(Date.parse(e.timestamp)));
    types[e.type] = (types[e.type] ?? 0) + 1;
    if (e.type === "message") {
      const m = e.message;
      assert.equal(typeof m.timestamp, "number");
      if (m.role === "user") assert.equal(typeof m.content, "string");
      if (m.role === "assistant") {
        assert.ok(Array.isArray(m.content));
        assert.ok(
          m.usage && typeof m.usage.totalTokens === "number" && m.usage.cost,
        );
        assert.ok(["stop", "toolUse"].includes(m.stopReason));
        assert.ok(m.model && m.provider && m.api);
        for (const b of m.content) {
          assert.ok(["text", "thinking", "toolCall"].includes(b.type));
          if (b.type === "toolCall") calls.set(b.id, b.name);
        }
      }
      if (m.role === "toolResult") {
        assert.equal(
          calls.get(m.toolCallId),
          m.toolName,
          "toolResult answers an earlier toolCall",
        );
        assert.equal(typeof m.isError, "boolean");
        assert.equal(m.content[0].type, "text");
      }
    }
    if (e.type === "label") assert.ok(ids.has(e.targetId));
    if (e.type === "custom") assert.ok(e.customType && e.data);
    if (e.type === "custom_message")
      assert.ok(e.customType && typeof e.content === "string");
  }
  assert.equal(roots, 1);
  for (const t of [
    "message",
    "custom",
    "model_change",
    "thinking_level_change",
    "session_info",
  ]) {
    assert.ok(types[t] > 0, `has ${t} entries`);
  }
  assert.ok(st.types["message:user"] > 50);
  assert.ok(st.types["message:assistant"] > 50);
  assert.ok(st.types["message:toolResult"] > 50);
  assert.ok(st.types["message:system"] === 1);
  assert.ok(st.types.label > 0, "labels");

  // pi's SessionManager agrees with the generator's own active-branch
  // bookkeeping: the leaf path is the reported active branch, not the whole
  // append-only file.
  const sm = SessionManager.inMemory(
    header.cwd,
    {},
    parseSessionEntries(fs.readFileSync(f, "utf8")),
  );
  assert.equal(sm.getEntryCount(), st.entries);
  assert.equal(sm.getBranch().length, st.activeBranchEntries);
});

test("fixture has branches, thinking blocks and varied tool result sizes", () => {
  const f = path.join(dir, "mix.jsonl");
  const st = writeFixture(f, { mb: 40, seed: 5 });
  assert.ok(st.branches >= 3, `branches: ${st.branches}`);
  let thinking = 0;
  let min = Infinity;
  let max = 0;
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line) continue;
    const e = JSON.parse(line);
    if (e.type !== "message") continue;
    if (
      e.message.role === "assistant" &&
      e.message.content.some(
        (/** @type {{type: string}} */ b) => b.type === "thinking",
      )
    )
      thinking++;
    if (e.message.role === "toolResult") {
      const n = e.message.content[0].text.length;
      min = Math.min(min, n);
      max = Math.max(max, n);
    }
  }
  assert.ok(thinking > 100);
  assert.ok(min < 100, `tiny tool results: ${min}`);
  assert.ok(
    max > 20000 && max <= 50000,
    `large tool results up to ~50 KB: ${max}`,
  );
});

test("fixture is deterministic per seed and size, and the size is on target", () => {
  const a = path.join(dir, "a.jsonl");
  const b = path.join(dir, "b.jsonl");
  const c = path.join(dir, "c.jsonl");
  const d = path.join(dir, "d.jsonl");
  const sa = writeFixture(a, { mb: 6, seed: 11 });
  writeFixture(b, { mb: 6, seed: 11 });
  writeFixture(c, { mb: 6, seed: 12 });
  writeFixture(d, { mb: 9, seed: 11 });
  assert.equal(sha(a), sha(b));
  assert.notEqual(sha(a), sha(c));
  assert.notEqual(sha(a), sha(d));
  const target = 6 * 1024 * 1024;
  assert.equal(fs.statSync(a).size, sa.bytes);
  assert.ok(
    sa.bytes >= target && sa.bytes < target + 200 * 1024,
    `size ${sa.bytes}`,
  );
});

test("default fixture is byte-identical to the v1 generator on origin/main", () => {
  // Pins computed from origin/main's src/fixture.mjs (the generator before
  // shapes existed), verified 2026-12-03 across sizes and seeds. The
  // long/long2x cases must measure the same bytes main produced, or every
  // consumer's numbers silently shift with this change. Divergence hid at
  // small sizes twice in review (RNG draw order, then label-pool order — the
  // latter only shows once a label entry is drawn, which small fixtures rarely
  // reach), so the pin covers 1/5/12/50 MB x seeds 1/3, not just one small
  // fixture. If this test fails, the default shape diverged — do not ship
  // that; see the byte-frozen note in writeDefaultShape.
  // columns: seed, mb, bytes, entries, branches, sha256
  /** @type {[number, number, number, number, number, string][]} */
  const pins = [
    [
      1,
      1,
      1076190,
      433,
      0,
      "85d75d7a1e923acaf5e90fe7d168eb0bee61d895dc89f3afdc04bca8dd10ec57",
    ],
    [
      1,
      5,
      5246312,
      2535,
      2,
      "799480acc8c15a143ac813b28255f8db878ce784710fa9a40f80402bb6662508",
    ],
    [
      1,
      12,
      12588394,
      5849,
      6,
      "5bc7414bb4048b6604be7034653fa5ef43e4061a4830112a91069623001a8720",
    ],
    [
      1,
      50,
      52435025,
      25058,
      11,
      "db6758e0bfdae21c7d7e3cb9337ba11879911dfa86da4e8a8921ddf01345cee3",
    ],
    [
      3,
      1,
      1055748,
      569,
      0,
      "d3f3f95ab215657e1e0b53e89bac9dbdc495ce1dca356ccd8004f8f65dc3a490",
    ],
    [
      3,
      5,
      5252708,
      2635,
      0,
      "86f0e14adfdf52468f071e8c91bf3c72a855d3df9b4493c64bde1ad0cf9501e0",
    ],
    [
      3,
      12,
      12583011,
      6215,
      3,
      "c710e74fc8aa9e11c89750f5a82c2dcb9fb9a7c287ef2a44950e0f6a2e424155",
    ],
    [
      3,
      50,
      52433039,
      24897,
      13,
      "7b46afc7b325acbaa8bfa7f1431140b40a5813143d1e78716f8050ef6ea452a9",
    ],
  ];
  for (const [seed, mb, bytes, entries, branches, sha256] of pins) {
    const f = path.join(dir, `pin-${mb}mb-s${seed}.jsonl`);
    const st = writeFixture(f, { mb, seed });
    assert.equal(
      sha(f),
      sha256,
      `sha256 of the ${mb} MiB seed-${seed} default fixture must match the v1 generator`,
    );
    assert.equal(st.bytes, bytes);
    assert.equal(st.entries, entries);
    assert.equal(st.branches, branches);
  }
});

test("ensureFixture caches by seed and size and leaves no temp files", () => {
  const cache = path.join(dir, "cache");
  const first = ensureFixture(cache, 2, 4);
  assert.equal(first.generated, true);
  assert.equal(first.file, fixturePath(cache, 2, 4));
  assert.equal(
    path.basename(first.file),
    "session-v1-seed4-2mb.jsonl",
    "the default shape keeps the v1 cache key: existing caches stay valid",
  );
  const second = ensureFixture(cache, 2, 4);
  assert.equal(second.generated, false);
  assert.equal(sha(first.file), sha(second.file));
  assert.deepEqual(fs.readdirSync(cache), [path.basename(first.file)]);
  assert.equal(ensureFixture(cache, 3, 4).generated, true);
  const rewound = ensureFixture(cache, 2, 4, "rewound");
  assert.equal(rewound.generated, true);
  assert.notEqual(rewound.file, first.file, "the cache key includes shape");
  assert.match(path.basename(rewound.file), /-rewound-/);
});

test("rewound fixture: navigate_tree-shaped valid tree, small active branch, pi parses it", () => {
  const f = path.join(dir, "rewound.jsonl");
  const st = writeFixture(f, { mb: 12, seed: 3, shape: "rewound" });
  const tree = readTree(f);
  assert.equal(tree.rest.length, st.entries);
  assert.equal(tree.totalBytes, st.bytes);
  assert.equal(tree.header.type, "session");

  // pi's own session parser accepts every generated entry (the devDependency
  // makes this a unit test; no pi process is started).
  const parsed = parseSessionEntries(fs.readFileSync(f, "utf8"));
  assert.equal(parsed.length, tree.rest.length + 1);
  const sm = SessionManager.inMemory(tree.header.cwd, {}, parsed);
  assert.equal(sm.getEntryCount(), st.entries);
  assert.equal(sm.getBranch().length, st.activeBranchEntries);
  assert.ok(
    sm.getBranch().length / sm.getEntryCount() < 0.1,
    `active entries ${sm.getBranch().length}/${sm.getEntryCount()}: the tree is mostly abandoned work`,
  );

  // Independently recompute the leaf path and its bytes.
  let activeBytes = 0;
  for (const id of tree.activeIds) {
    const p = tree.positions.get(id);
    assert.ok(p, `position of active entry ${id}`);
    activeBytes += p.end - p.start;
  }
  assert.equal(activeBytes, st.activeBranchBytes);
  assert.equal(tree.activeIds.size, st.activeBranchEntries);
  assert.ok(
    st.activeBranchRatio >= 0.01 && st.activeBranchRatio <= 0.021,
    `active branch ratio ${(st.activeBranchRatio * 100).toFixed(2)}%`,
  );

  const summaries = tree.rest.filter((e) => e.type === "branch_summary");
  const rewindsPerMb = summaries.length / 12;
  assert.ok(
    rewindsPerMb >= 0.8 && rewindsPerMb <= 1.5,
    `rewinds per MB ${rewindsPerMb}`,
  );
  assert.ok(summaries.length >= 8, `branch summaries: ${summaries.length}`);

  const activeEntries = tree.rest.filter((e) => tree.activeIds.has(e.id));
  const activeAnchors = activeEntries.filter(
    (e) => e.type === "label" && e.label?.startsWith("anchor:"),
  );
  assert.ok(
    activeAnchors.length >= summaries.length,
    `active anchors ${activeAnchors.length} vs summaries ${summaries.length}`,
  );
  for (const summary of summaries) {
    const parent = tree.byId.get(summary.parentId);
    assert.equal(parent?.type, "label", "summary is parented on an anchor");
    assert.match(parent?.label ?? "", /^anchor:/);
    assert.ok(
      tree.activeIds.has(summary.id),
      "the summary chain is the active branch",
    );
    const abandonedLeaf = tree.byId.get(summary.fromId);
    assert.equal(abandonedLeaf?.type, "label");
    assert.match(abandonedLeaf?.label ?? "", /^branch:/);
    assert.ok(
      !tree.activeIds.has(summary.fromId),
      "branch_summary.fromId is the abandoned leaf",
    );
  }
  for (const e of tree.rest.filter(
    (x) => x.type === "label" && x.label?.startsWith("branch:"),
  )) {
    assert.ok(!tree.activeIds.has(e.id), "branch labels stay abandoned");
  }
});

test("compacted fixture: compactions on the active path, most bytes before the last kept entry", () => {
  const f = path.join(dir, "compacted.jsonl");
  const st = writeFixture(f, { mb: 10, seed: 2, shape: "compacted" });
  const tree = readTree(f);
  const parsed = parseSessionEntries(fs.readFileSync(f, "utf8"));
  assert.equal(parsed.length, tree.rest.length + 1);
  const sm = SessionManager.inMemory(tree.header.cwd, {}, parsed);
  assert.equal(sm.getBranch().length, st.activeBranchEntries);
  assert.equal(st.branches, 0, "the compacted control shape is linear");
  assert.ok(st.activeBranchRatio > 0.98);

  const compactions = tree.rest.filter((e) => e.type === "compaction");
  assert.ok(compactions.length >= 4, `compactions: ${compactions.length}`);
  for (const c of compactions) {
    assert.ok(tree.activeIds.has(c.id), "compaction is on the active path");
    assert.ok(tree.byId.has(c.firstKeptEntryId), "firstKeptEntryId exists");
  }
  const last = compactions.at(-1);
  assert.ok(last, "at least one compaction");
  const keptPosition = tree.positions.get(last.firstKeptEntryId);
  assert.ok(keptPosition, "position of firstKeptEntryId");
  const beforeRatio = keptPosition.start / tree.totalBytes;
  assert.ok(
    beforeRatio > 0.85,
    `bytes before the final firstKeptEntryId: ${(beforeRatio * 100).toFixed(1)}%`,
  );

  // pi's compaction-aware context starts at the final compaction and then
  // resumes at firstKeptEntryId; it does not replay the megabytes before it.
  const context = sm.buildContextEntries();
  assert.equal(context[0]?.id, last.id);
  assert.ok(
    context.some((e) => e.id === last.firstKeptEntryId),
    "context includes the first kept entry after the compaction marker",
  );
  assert.ok(
    context.length < Math.max(10, sm.getBranch().length * 0.05),
    `compaction-aware context entries ${context.length} vs branch ${sm.getBranch().length}`,
  );
});

test("fixture determinism and cache keys include shape", () => {
  const a = path.join(dir, "shape-a.jsonl");
  const b = path.join(dir, "shape-b.jsonl");
  const c = path.join(dir, "shape-c.jsonl");
  writeFixture(a, { mb: 3, seed: 17, shape: "rewound" });
  writeFixture(b, { mb: 3, seed: 17, shape: "rewound" });
  writeFixture(c, { mb: 3, seed: 17, shape: "compacted" });
  assert.equal(sha(a), sha(b));
  assert.notEqual(sha(a), sha(c));
  assert.notEqual(
    fixturePath(dir, 3, 17, "rewound"),
    fixturePath(dir, 3, 17, "compacted"),
  );
  assert.match(fixturePath(dir, 3, 17, "rewound"), /rewound/);
});
