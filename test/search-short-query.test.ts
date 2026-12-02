import assert from "node:assert/strict";
import test from "node:test";
import { analyzeQuery, contentScore, MAX_HAN_PAIR_PROBES, NORMALIZER_VERSION, ANALYZER_VERSION } from "../server/search/lexical.ts";
import { SQLiteSearchBackend } from "../server/search/backend.ts";
import { ReferenceSearchBackend } from "../server/search/backend-reference.ts";
import { dateRange } from "../server/search/date.ts";
import { c01Query, c01Correction, shortQueryCases, shortSource } from "./search-short-query-fixture.ts";

test("bounded Han pairs use first occurrence, deduplicate, preserve whole/trigrams and existing index version", () => {
  assert.equal(NORMALIZER_VERSION, "nfkc-lower-whitespace-v1");
  assert.equal(ANALYZER_VERSION, "trigram-shortpostings-id-v1");
  const c = analyzeQuery(c01Query);
  assert.deepEqual(c.hanPairs, ["菖蒲", "現行", "決定", "撤回"]);
  assert(c.probes.includes("菖蒲に"));
  assert(c.probes.includes("蒲につ"));
  const legacyProbes = [...c.whole, ...c.probes.filter(p => [...p].length >= 3)];
  assert(!legacyProbes.some(p => c01Correction.includes(p)), "old whole/trigram routes miss the correction");
  assert(c.probes.some(p => c01Correction.includes(p)), "new short route reaches the correction");
  assert(!c.hanPairs.includes("会議")); // within a four-Han run
  assert(!c.short.includes("山茶"));
  const repeats = analyzeQuery("菖蒲について菖蒲と菖蒲。桔梗、牡丹、芙蓉、決定、撤回、現行、内容、区別、会議");
  assert.equal(repeats.hanPairs.length, MAX_HAN_PAIR_PROBES);
  assert.deepEqual(repeats.hanPairs, ["菖蒲", "桔梗", "牡丹", "芙蓉"]);
  assert.equal(new Set(repeats.probes).size, repeats.probes.length);
  assert.equal(analyzeQuery("あ".repeat(500)).hanPairs.length, 0);
  assert(analyzeQuery("🙂".repeat(512)));
  assert.throws(() => analyzeQuery("🙂".repeat(513)), /SEARCH_QUERY_INVALID/);
  assert.throws(() => analyzeQuery("菖蒲\0"), /SEARCH_QUERY_INVALID/);
  assert.deepEqual(analyzeQuery("𠮷野について").hanPairs, ["𠮷野"]);
  assert.deepEqual(analyzeQuery("山茶花について").hanPairs, []);
  assert.deepEqual(analyzeQuery("設計ＤＢとＰＲ３９、🙂").hanPairs, ["設計"]);
  assert.equal(contentScore("菖蒲", analyzeQuery("菖蒲")), 10.125); // no double scoring
  assert.equal(contentScore("菖蒲", analyzeQuery("菖蒲について")), 2.125);
});

for (const [name, make] of Object.entries({
  sqlite: () => new SQLiteSearchBackend(":memory:", { create: true }),
  reference: () => new ReferenceSearchBackend(),
})) {
  test(name + " C01 and independent names retain correct original in Top5 with >100 noisy matches", () => {
    for (const c of shortQueryCases()) {
      const db = make();
      try {
        db.applyPage({ upserts: c.sources, deletes: [] });
        const f = { query: c.query, target: "archive" as const, scopeLocalRanking: true, allowsScope: () => true, eligible: () => true };
        const ids = db.query(f).hits.map(h => h.citation.target === "archive" && h.citation.messageId);
        assert(ids.slice(0, 5).includes("correct"), c.id + " Top5");
        assert.deepEqual(db.query({ ...f, limit: 5 }).hits, db.query(f).hits.slice(0, 5));
        assert.deepEqual(db.query({ ...f, limit: 10 }).hits, db.query(f).hits.slice(0, 10));
        if (c.id === "C01-noise-dev") {
          assert.equal(ids.length, 100);
          assert.equal(ids.indexOf("correct"), 1);
          assert.equal(db.query(f).limited, true);
          assert(ids.includes("other")); // same-name false positives remain observable
        }
      } finally { db.close(); }
    }
  });

  test(name + " bounded short probes still filter date, history, scope, persona and eligibility before K", () => {
    const db = make();
    try {
      const good = shortSource("good", "菖蒲の上限は12人。", { recordedAt: Date.parse("2026-11-09T12:00:00+09:00"), personaId: "wanted" });
      const filtered = Array.from({ length: 120 }, (_, i) => shortSource("excluded-" + i, "菖蒲について", i % 3 === 0
        ? { current: false } : i % 3 === 1 ? { visibility: "private" } : { personaId: "other" }));
      db.applyPage({ upserts: [good, ...filtered, shortSource("ineligible", "菖蒲について", { personaId: "wanted" })], deletes: [] });
      const base = { query: "菖蒲について", target: "archive" as const, personaId: "wanted", limit: 5, scopeLocalRanking: true,
        allowsScope: (_t: unknown, _p: unknown, v: string) => v === "public",
        eligible: (ref: any) => ref.messageId !== "ineligible" };
      for (const mode of ["strict", "approx"] as const) {
        const r = dateRange({ mode, anchorDate: "2026-11-11", timeZone: "Asia/Tokyo" });
        const hits = db.query({ ...base, from: r.startInclusive, until: r.endExclusive }).hits;
        assert.deepEqual(hits.map(h => (h.citation as any).messageId), mode === "strict" ? [] : ["good"]);
      }
      assert.doesNotThrow(() => db.query({ ...base, query: "菖蒲' OR 1=1 -- （）\"" }));
    } finally { db.close(); }
  });
}
