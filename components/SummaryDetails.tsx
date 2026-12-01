import React, { useEffect, useRef, useState } from "react";
import { AppAPIError, appRequest, roomPath, type MessageDTO, type RunDTO } from "../services/appClient";

/** This component is keyed by authentication/Room scope. Source text stays in memory. */
export default function SummaryDetails({ roomId, run, onError }: {
  roomId: string;
  run: RunDTO;
  onError: (cause: unknown) => void;
}) {
  const [opened, setOpened] = useState<MessageDTO>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), [roomId, run.runId]);
  async function openSource(source: { id: string; revision: number }) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setOpened(undefined); setError(""); setBusy(true);
    try {
      const value = await appRequest<MessageDTO>(`${roomPath(roomId)}/messages/${encodeURIComponent(source.id)}/revisions/${source.revision}`,
        "GET", undefined, controller.signal);
      if (!controller.signal.aborted && request.current === controller) setOpened(value);
    } catch (cause) {
      if (controller.signal.aborted || request.current !== controller) return;
      if (cause instanceof AppAPIError && (cause.status === 401 || cause.status === 403)) onError(cause);
      setError("原文を表示できません。閲覧権限または保存状態を確認してください。");
    } finally {
      if (!controller.signal.aborted && request.current === controller) setBusy(false);
    }
  }
  if (!run.summaries?.length) return null;
  const status = { off: "OFF", unused: "未使用", generated: "新規生成", reused: "再利用" };
  return <div aria-label="履歴要約の利用状況" className="mt-2 space-y-2">
    {run.summaries.map(plan => <div key={plan.personaId}>
      <p>履歴要約: {status[plan.status]}{plan.reason ? ` · ${plan.reason}` : ""}</p>
      {plan.sources.map(source => <div key={`${source.summaryId}:${source.version}`} className="mt-1 border-l border-zinc-700 pl-2">
        <p>発言 {source.firstSeq}–{source.lastSeq} · 要約版 {source.version}</p>
        <p>生成Call: {source.producerCallId}</p>
        {source.producerUsage && <div aria-label="要約生成のUsage">
          <p>Usage: {source.producerUsage.completeness} · {source.producerUsage.state}</p>
          <p>費用 (micros): {source.producerUsage.actualCostMicros === null ? "不明" : source.producerUsage.actualCostMicros}
            {` · 予約 ${source.producerUsage.reservedCostMicros}`}</p>
          <pre className="whitespace-pre-wrap break-words">{JSON.stringify(source.producerUsage.usage, null, 2)}</pre>
        </div>}
        <div className="flex flex-wrap gap-2">{(source.messages ?? []).map((message, index) =>
          <button className="text-blue-300 underline" type="button" disabled={busy}
            key={`${message.id}:${message.revision}`} aria-label={`要約の原文 ${index + 1} を開く`}
            onClick={() => void openSource(message)}>原文 {index + 1} · 版 {message.revision}</button>)}</div>
      </div>)}
    </div>)}
    {busy && <p role="status">原文を確認しています…</p>}
    {error && <p role="alert">{error}</p>}
    {opened && <div aria-label="要約に使用した原文" className="rounded border border-zinc-700 p-2">
      <div className="flex justify-between"><span>原文 · 版 {opened.revision}</span>
        <button onClick={() => setOpened(undefined)}>原文を閉じる</button></div>
      <p className="whitespace-pre-wrap break-words">{opened.content}</p>
    </div>}
  </div>;
}
