import { getGeminiModelCapability, type GeminiThinkingLevel } from "../shared/model-capabilities";
import React from "react";
import type { SubAgentDefinition, SubAgentExecutionPolicy } from "../types";
import {
  createBlankSubAgent,
  createCheckerPreset,
  createTaskAnalystPreset,
} from "../services/subagents/presets";
import {
  GOOGLE_SUBAGENT_MODELS,
  getSubAgentModelLabel,
  getSubAgentProviderLabel,
} from "../utils/subAgentConfigDisplay";

export default function SubAgentConfigPanel({
  policy,
  workers,
  onPolicyChange,
  onWorkersChange,
  allowedModels,
}: {
  policy?: SubAgentExecutionPolicy;
  workers: SubAgentDefinition[];
  onPolicyChange: (value: SubAgentExecutionPolicy) => void;
  onWorkersChange: (value: SubAgentDefinition[]) => void;
  allowedModels?: string[];
}) {
  const add = (worker: SubAgentDefinition) => {
    if (workers.length >= 4) return;
    const model = !allowedModels || allowedModels.includes(worker.model) ? worker.model : allowedModels[0] ?? worker.model;
    const capability = getGeminiModelCapability(model);
    const { thinkingBudget: _budget, thinkingLevel: _level, ...rest } = worker;
    onWorkersChange([...workers, { ...rest, model, ...(capability
      ? { thinkingLevel: worker.thinkingLevel && capability.thinkingLevels.includes(worker.thinkingLevel) ? worker.thinkingLevel : capability.defaultThinkingLevel }
      : { thinkingBudget: model === "gemini-2.5-pro" ? 128 : 0 }) }]);
  };
  const modelChoices = allowedModels ?? GOOGLE_SUBAGENT_MODELS;
  const update = (index: number, patch: Partial<SubAgentDefinition>) =>
    onWorkersChange(
      workers.map((worker, i) =>
        i === index ? { ...worker, ...patch } : worker,
      ),
    );
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= workers.length) return;
    const next = [...workers];
    [next[index], next[target]] = [next[target], next[index]];
    onWorkersChange(next);
  };
  return (
    <details className="border border-slate-700 rounded-lg p-3 mt-4">
      <summary className="font-semibold cursor-pointer">
        Private SubAgents (fixed serial)
      </summary>
      <p className="text-xs text-zinc-400 mt-2">
        Private reports are kept in authorized internal segments and are not
        automatically included in public replies.
      </p>
      <label className="block mt-3 text-sm">
        SubAgent mode
        <select
          className="w-full bg-slate-800 p-2 rounded"
          value={policy?.mode ?? "off"}
          onChange={(e) =>
            onPolicyChange({ mode: e.target.value as "off" | "fixed_serial" })
          }
        >
          <option value="off">Off</option>
          <option value="fixed_serial">Fixed serial</option>
        </select>
      </label>
      <div className="flex flex-wrap gap-2 my-3">
        <button type="button" onClick={() => add(createTaskAnalystPreset())}>
          + Task Analyst
        </button>
        <button type="button" onClick={() => add(createCheckerPreset())}>
          + Checker
        </button>
        <button type="button" onClick={() => add(createBlankSubAgent())}>
          + Blank worker
        </button>
      </div>
      {workers.map((worker, index) => (
        <div
          key={worker.id}
          className="border border-slate-700 rounded p-3 mb-3 space-y-2"
        >
          <div className="flex gap-2 items-center">
            <input
              type="checkbox"
              checked={worker.isEnabled}
              onChange={(e) => update(index, { isEnabled: e.target.checked })}
            />
            <input
              className="flex-1 bg-slate-800 p-2"
              value={worker.name}
              onChange={(e) => update(index, { name: e.target.value })}
            />
            <button
              type="button"
              onClick={() => move(index, -1)}
              disabled={!index}
            >
              ↑
            </button>
            <button
              type="button"
              onClick={() => move(index, 1)}
              disabled={index === workers.length - 1}
            >
              ↓
            </button>
            <button
              type="button"
              onClick={() =>
                onWorkersChange(workers.filter((_, i) => i !== index))
              }
            >
              Delete
            </button>
          </div>
          <input
            className="w-full bg-slate-800 p-2"
            placeholder="Description"
            value={worker.description ?? ""}
            onChange={(e) => update(index, { description: e.target.value })}
          />
          <div className="grid grid-cols-2 gap-2">
            <label>
              Provider
              <select
                className="w-full bg-slate-800 p-2"
                value={worker.provider}
                onChange={(e) => update(index, { provider: e.target.value })}
              >
                {worker.provider !== "google" && (
                  <option value={worker.provider}>
                    {getSubAgentProviderLabel(worker.provider)}
                  </option>
                )}
                <option value="google">Google</option>
              </select>
            </label>
            <label>
              Gemini model
              <select
                className="w-full bg-slate-800 p-2"
                value={worker.model}
                onChange={(e) => {
                  const model = e.target.value, capability = getGeminiModelCapability(model);
                  update(index, { model, thinkingBudget: capability ? undefined : model === "gemini-2.5-pro" ? 128 : 0,
                    thinkingLevel: capability?.defaultThinkingLevel });
                }}
              >
                {!modelChoices.includes(worker.model) && (
                  <option value={worker.model}>
                    {getSubAgentModelLabel(worker.model)}
                  </option>
                )}
                {modelChoices.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <input
            className="w-full bg-slate-800 p-2"
            placeholder="Capability / task type"
            value={worker.capabilities?.[0] ?? ""}
            onChange={(e) => update(index, { capabilities: [e.target.value] })}
          />
          <textarea
            className="w-full bg-slate-800 p-2"
            rows={4}
            value={worker.systemInstruction}
            onChange={(e) =>
              update(index, { systemInstruction: e.target.value })
            }
          />
          <div className="grid grid-cols-2 gap-2">
            <label>
              {getGeminiModelCapability(worker.model) ? "Thinking level" : "Thinking budget"}
              {getGeminiModelCapability(worker.model) ? (
                <select aria-label={`Thinking level for ${worker.name}`} className="w-full bg-slate-800 p-2"
                  value={worker.thinkingLevel ?? getGeminiModelCapability(worker.model)!.defaultThinkingLevel}
                  onChange={(e) => update(index, { thinkingLevel: e.target.value as GeminiThinkingLevel, thinkingBudget: undefined })}>
                  {getGeminiModelCapability(worker.model)!.thinkingLevels.map(level => <option key={level} value={level}>{level}</option>)}
                </select>
              ) : (
                <input type="number" className="w-full bg-slate-800 p-2" value={worker.thinkingBudget ?? ""} placeholder="Provider default"
                  onChange={(e) => update(index, { thinkingBudget: e.target.value === "" ? undefined : Number(e.target.value), thinkingLevel: undefined })} />
              )}
            </label>
            <label>
              Max output tokens
              <input
                type="number"
                className="w-full bg-slate-800 p-2"
                value={worker.maxOutputTokens ?? 2048}
                onChange={(e) =>
                  update(index, { maxOutputTokens: Number(e.target.value) })
                }
              />
            </label>
          </div>
        </div>
      ))}
    </details>
  );
}
