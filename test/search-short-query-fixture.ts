import { createHash } from "node:crypto";
import type { ArchiveRef, SearchSource } from "../shared/search-sources.ts";

/** Independent dev diagnosis. Does not change MEM-3 Gold or reuse heldout. */
export const SHORT_QUERY_FIXTURE_VERSION = "issue46-short-query-dev-v2";
export const c01Query = "菖蒲について古い会議記録とMemoryが違います。現行の決定と、撤回された内容を区別して教えてください。";
export const c01Correction = "11月10日、松井：菖蒲の記録を訂正する。上限は12人が正しく、上限は18人という決定は撤回した。";
export function shortSource(id: string, text: string, changes: Partial<SearchSource> = {}): SearchSource {
  const ref: ArchiveRef = {
    target: "archive", workspaceId: "short-query-dev", roomId: "room",
    messageId: id, revisionId: "revision-" + id, segmentId: "segment-" + id,
    version: 1, segmentDigest: createHash("sha256").update(text).digest("hex"),
  };
  return {
    ...ref, ref, sourceId: ref.segmentId, groupId: id, text, current: true,
    personaId: null, speakerId: null, role: "user", visibility: "public",
    channel: "public_message", recordedAt: Date.parse("2026-11-10T12:00:00+09:00"),
    ...changes,
  };
}
export const c01Sources = [
  shortSource("old", "11月6日、松井：菖蒲は上限は18人とする。これは当時の決定である。"),
  shortSource("correct", c01Correction),
  shortSource("other", "菖蒲展示チームは別案件の資料整理を行った。現在の担当や日程の決定はこの資料にはない。"),
  shortSource("input", c01Query),
];
export function shortQueryCases(noiseCount = 140) {
  const noise = Array.from({ length: noiseCount }, (_, i) => shortSource("noise-" + i,
    i % 2 ? "会議で現行の決定を確認した。別の資料。" : "菖蒲展示チームは別の会議に出席した。"));
  // Judged before any retrieval: every deliberately unrelated source is explicit
  // grade 0. An unknown result must fail scoring, never silently become grade 0.
  const c01Grades = { correct: 2, old: 1, other: 0, input: 0 };
  return [
    { id: "C01-dev", query: c01Query, sources: c01Sources, grades: c01Grades },
    { id: "C01-noise-dev", query: c01Query, sources: [...c01Sources, ...noise],
      grades: { ...c01Grades, ...Object.fromEntries(noise.map(s => [s.groupId, 0])) } },
    ...["桔梗", "牡丹", "芙蓉", "山茶花"].map((name) => ({
      id: "name-" + name, query: name + "について教えてください。",
      sources: [shortSource("correct", name + "の上限は7人。"), shortSource("other", "無関係な資料。")],
      grades: { correct: 2, other: 0 },
    })),
    { id: "mixed", query: "設計ＤＢについてＰＲ３９と🙂", sources: [shortSource("correct", "設計DBのPR39は🙂付き。")], grades: { correct: 2 } },
    { id: "one", query: "猫", sources: [shortSource("correct", "猫の移送は延期。")], grades: { correct: 2 } },
    { id: "id", query: "correct", sources: [shortSource("correct", "識別子で原文を開く。")], grades: { correct: 2 } },
    { id: "long", query: "菖蒲について" + "あ".repeat(491), sources: [shortSource("correct", "菖蒲の上限は7人。")], grades: { correct: 2 } },
  ];
}
