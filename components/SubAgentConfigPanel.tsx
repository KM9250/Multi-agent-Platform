import { getGeminiModelCapability, isTextWorkerModel, type GeminiThinkingLevel, type ModelEffort } from "../shared/model-capabilities";
import type { ModelsByProvider } from "../shared/app-contracts";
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

const providerLabels = { google: "Google", openai: "OpenAI", anthropic: "Anthropic" } as const;
function modelSettings(provider: string, model: string): Partial<SubAgentDefinition> {
  const capability = getGeminiModelCapability(model);
  const textWorker = isTextWorkerModel(provider, model);
  return { provider, model, effort: textWorker ? "medium" : undefined,
    thinkingLevel: capability?.defaultThinkingLevel,
    thinkingBudget: capability || textWorker ? undefined : model === "gemini-2.5-pro" ? 128 : 0 };
}

export default function SubAgentConfigPanel({
  policy,
  workers,
  onPolicyChange,
  onWorkersChange,
  allowedModels,
  modelsByProvider,
}: {
  policy?: SubAgentExecutionPolicy;
  workers: SubAgentDefinition[];
  onPolicyChange: (value: SubAgentExecutionPolicy) => void;
  onWorkersChange: (value: SubAgentDefinition[]) => void;
  allowedModels?: string[];
  modelsByProvider?: ModelsByProvider;
}) {
  const providers = modelsByProvider ? Object.keys(modelsByProvider) : ["google"];
  const availableModels = (provider: string): readonly string[] => {
    if (!modelsByProvider) return allowedModels ?? GOOGLE_SUBAGENT_MODELS;
    return Object.hasOwn(modelsByProvider, provider) ? modelsByProvider[provider as keyof ModelsByProvider] ?? [] : [];
  };
  const add = (worker: SubAgentDefinition) => {
    if (workers.length >= 4) return;
    const choices = availableModels(worker.provider);
    const model = choices.includes(worker.model) ? worker.model : choices[0] ?? worker.model;
    const settings = modelSettings(worker.provider, model);
    if (worker.thinkingLevel && getGeminiModelCapability(model)?.thinkingLevels.includes(worker.thinkingLevel))
      settings.thinkingLevel = worker.thinkingLevel;
    onWorkersChange([...workers, { ...worker, ...settings }]);
  };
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
      {workers.map((worker, index) => {
        const modelChoices = availableModels(worker.provider);
        const usesEffort = isTextWorkerModel(worker.provider, worker.model);
        const capability = getGeminiModelCapability(worker.model);
        return (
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
                onChange={(event) => {
                  const provider = event.target.value;
                  const model = availableModels(provider)[0];
                  if (model) update(index, modelSettings(provider, model));
                }}
              >
                {!providers.includes(worker.provider) && (
                  <option value={worker.provider}>
                    {modelsByProvider ? `${worker.provider} (unavailable)` : getSubAgentProviderLabel(worker.provider)}
                  </option>
                )}
                {providers.map(id => <option key={id} value={id}>{providerLabels[id as keyof ModelsByProvider]}</option>)}
              </select>
            </label>
            <label>
              {modelsByProvider ? "Worker model" : "Gemini model"}
              <select
                className="w-full bg-slate-800 p-2"
                value={worker.model}
                onChange={(e) => update(index, modelSettings(worker.provider, e.target.value))}
              >
                {!modelChoices.includes(worker.model) && (
                  <option value={worker.model}>
                    {modelsByProvider ? `${worker.model} (unavailable)` : getSubAgentModelLabel(worker.model)}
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
              {usesEffort ? "Effort" : capability ? "Thinking level" : "Thinking budget"}
              {usesEffort ? (
                <select aria-label={`Effort for ${worker.name}`} className="w-full bg-slate-800 p-2"
                  value={worker.effort ?? "medium"} onChange={event => update(index, { effort: event.target.value as ModelEffort })}>
                  {["low", "medium", "high"].map(value => <option key={value} value={value}>{value}</option>)}
                </select>
              ) : capability ? (
                <select aria-label={`Thinking level for ${worker.name}`} className="w-full bg-slate-800 p-2"
                  value={worker.thinkingLevel ?? capability.defaultThinkingLevel}
                  onChange={(e) => update(index, { thinkingLevel: e.target.value as GeminiThinkingLevel, thinkingBudget: undefined })}>
                  {capability.thinkingLevels.map(level => <option key={level} value={level}>{level}</option>)}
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
        );
      })}
    </details>
  );
}
