import { getGeminiModelCapability, type GeminiThinkingLevel } from "../shared/model-capabilities";
import React, { useState, useEffect, useRef } from "react";
import {
  X,
  Shuffle,
  Brain,
  Upload,
  Image as ImageIcon,
  Smile,
  Cpu,
  History,
} from "lucide-react";
import {
  Agent,
  ModelType,
  AgentFramework,
  AgentContextFile,
  SubAgentDefinition,
  SubAgentExecutionPolicy,
} from "../types";
import { AVATAR_COLORS, MODEL_OPTIONS, FRAMEWORK_OPTIONS } from "../constants";
import { getStrategy } from "../services/agentStrategies";
import AgentContextFileList from "./AgentContextFileList";
import {
  createAgentContextFile,
  normalizeAgent,
  normalizeContextFileOrder,
} from "../utils/contextFiles";
import type { ContextMode } from "../shared/context-contracts";
import type { ModelsByProvider } from "../shared/app-contracts";
import { ContextModeOptions } from "./ContextModeSelect";
import SubAgentConfigPanel from "./SubAgentConfigPanel";

interface AgentModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (agent: Agent) => void | boolean | Promise<void | boolean>;
  allowedModels?: string[];
  modelsByProvider?: ModelsByProvider;
  savedContextAttachments?: { id: string; name: string; url: string }[];
  onRemoveSavedContext?: (id: string) => void;
  editingAgent?: Agent | null;
}

const AgentModal: React.FC<AgentModalProps> = ({
  isOpen,
  onClose,
  onSave,
  editingAgent,
  allowedModels,
  modelsByProvider,
  savedContextAttachments = [],
  onRemoveSavedContext,
}) => {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [description, setDescription] = useState("");
  const [systemInstruction, setSystemInstruction] = useState("");
  const [provider, setProvider] = useState<string>();
  const [model, setModel] = useState<string>(ModelType.GEMINI_3_8_FLASH);
  const [framework, setFramework] = useState<AgentFramework>("standard");

  const [additionalContextFiles, setAdditionalContextFiles] = useState<
    AgentContextFile[]
  >([]);
  const [contextUploadErrors, setContextUploadErrors] = useState<string[]>([]);

  // Avatar state
  const [avatarType, setAvatarType] = useState<"emoji" | "image">("emoji");
  const [emojiAvatar, setEmojiAvatar] = useState("🤖");
  const [imageAvatar, setImageAvatar] = useState<string>("");

  const [color, setColor] = useState(AVATAR_COLORS[0]);
  const [thinkingBudget, setThinkingBudget] = useState<number | undefined>();
  const [thinkingLevel, setThinkingLevel] = useState<GeminiThinkingLevel | undefined>("medium");
  const modelCapability = getGeminiModelCapability(model);
  const [contextMode, setContextMode] = useState<ContextMode | "">("");
  const [summaryMode, setSummaryMode] = useState<"off" | "auto" | "">("");
  const [historyWindow, setHistoryWindow] = useState<number>(0);
  const [pinFirstMessage, setPinFirstMessage] = useState<boolean>(true);
  const [subAgents, setSubAgents] = useState<SubAgentDefinition[]>([]);
  const [subAgentPolicy, setSubAgentPolicy] = useState<SubAgentExecutionPolicy>(
    { mode: "off" },
  );
  const [groups, setGroups] = useState("");
  const [participationProfile, setParticipationProfile] = useState("");

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mdInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingAgent) {
      setName(editingAgent.name);
      setDescription(editingAgent.description);
      setSystemInstruction(editingAgent.systemInstruction);
      setAdditionalContextFiles(
        normalizeContextFileOrder(editingAgent.additionalContextFiles || []),
      );
      setContextUploadErrors([]);
      setProvider(editingAgent.provider);
      setModel(editingAgent.model);
      setFramework(editingAgent.framework || "standard");
      setColor(editingAgent.color);
      setThinkingBudget(editingAgent.thinkingBudget);
      setThinkingLevel(editingAgent.thinkingLevel);
      setContextMode(editingAgent.contextMode ?? "");
      setSummaryMode(editingAgent.summaryMode ?? "");
      setHistoryWindow(editingAgent.historyWindow ?? 0);
      setPinFirstMessage(editingAgent.pinFirstMessage ?? true);
      setSubAgents(editingAgent.subAgents ?? []);
      setSubAgentPolicy(editingAgent.subAgentPolicy ?? { mode: "off" });
      setGroups((editingAgent.groups ?? []).join(", "));
      setParticipationProfile(editingAgent.participationProfile ?? "");

      if (editingAgent.avatarType === "image") {
        setAvatarType("image");
        setImageAvatar(editingAgent.avatar);
        setEmojiAvatar("🤖"); // Reset to default fallback
      } else {
        setAvatarType("emoji");
        setEmojiAvatar(editingAgent.avatar);
        setImageAvatar("");
      }
    } else {
      resetForm();
    }
  }, [editingAgent, isOpen]);

  const resetForm = () => {
    setName("");
    setDescription("");
    setSystemInstruction("You are a helpful AI assistant.");
    setAdditionalContextFiles([]);
    setProvider(undefined);
    setContextUploadErrors([]);
    const selected = !allowedModels || allowedModels.includes(ModelType.GEMINI_3_8_FLASH)
      ? ModelType.GEMINI_3_8_FLASH : allowedModels[0] ?? "";
    setModel(selected);
    const capability = getGeminiModelCapability(selected);
    setThinkingLevel(capability?.defaultThinkingLevel);
    setThinkingBudget(capability ? undefined : selected === ModelType.GEMINI_2_5_PRO ? 128 : 0);
    setFramework("standard");
    setAvatarType("emoji");
    setEmojiAvatar("🤖");
    setImageAvatar("");
    setColor(AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)]);
    setContextMode("");
    setSummaryMode("");
    setHistoryWindow(0);
    setPinFirstMessage(true);
    setSubAgents([]);
    setSubAgentPolicy({ mode: "off" });
    setGroups("");
    setParticipationProfile("");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // If the image tab is selected but nothing was uploaded, fall back to the
    // emoji avatar entirely — saving avatarType 'image' with an emoji string
    // would render a broken <img> everywhere the avatar is shown.
    const effectiveAvatarType =
      avatarType === "image" && imageAvatar ? "image" : "emoji";
    setSaving(true);
    setSaveError(false);
    try {
      const saved = await onSave({
        id: editingAgent ? editingAgent.id : crypto.randomUUID(),
        name: name || "Unnamed Agent",
        description,
        systemInstruction,
        ...(editingAgent?.importedSystemInstruction !== undefined
          ? {
              importedSystemInstruction: editingAgent.importedSystemInstruction,
              importedSystemInstructionFileName:
                editingAgent.importedSystemInstructionFileName,
            }
          : {}),
        additionalContextFiles: normalizeContextFileOrder(
          additionalContextFiles,
        ),
        ...(provider ? { provider } : {}),
        model,
        framework,
        ...(contextMode ? { contextMode } : {}),
        ...(summaryMode ? { summaryMode } : {}),
        color,
        avatar: effectiveAvatarType === "image" ? imageAvatar : emojiAvatar,
        avatarType: effectiveAvatarType,
        isEnabled: editingAgent ? editingAgent.isEnabled : true,
        ...(modelCapability
          ? { thinkingLevel: thinkingLevel ?? modelCapability.defaultThinkingLevel }
          : thinkingBudget === undefined ? {} : { thinkingBudget }),
        historyWindow,
        pinFirstMessage,
        subAgents,
        subAgentPolicy,
        groups: [
          ...new Set(
            groups
              .split(",")
              .map((value) => value.trim())
              .filter(Boolean),
          ),
        ],
        participationProfile: participationProfile.trim(),
      });
      if (saved !== false) onClose();
      else setSaveError(true);
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  };

  const generateRandomAvatar = () => {
    const emojis = [
      "🤖",
      "👽",
      "👻",
      "🤡",
      "🤠",
      "🧠",
      "⚡",
      "🐉",
      "🦉",
      "🦊",
      "🐯",
      "🦄",
      "🐳",
      "🦖",
    ];
    setEmojiAvatar(emojis[Math.floor(Math.random() * emojis.length)]);
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (
      !file ||
      !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
      file.size > 8 * 1024 * 1024
    )
      return;

    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = () => {
        // Create canvas for cropping/resizing
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        const size = 128; // Standardize size

        canvas.width = size;
        canvas.height = size;

        // Calculate center crop
        const minDim = Math.min(img.width, img.height);
        const sx = (img.width - minDim) / 2;
        const sy = (img.height - minDim) / 2;

        if (ctx) {
          ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
          const dataUrl = canvas.toDataURL("image/jpeg", 0.85); // Compress slightly
          setImageAvatar(dataUrl);
        }
      };
      img.src = event.target?.result as string;
    };
    reader.readAsDataURL(file);
  };

  const handleMdUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected: File[] = Array.from(e.target.files ?? []);
    if (selected.length === 0) return;

    const results = await Promise.all(
      selected.map(async (file, index) => {
        try {
          const text = await file.text();
          return {
            file: createAgentContextFile(
              file,
              text,
              additionalContextFiles.length + index,
            ),
          };
        } catch {
          return { error: `Failed to read ${file.name}` };
        }
      }),
    );

    const newFiles = results.flatMap((r) => (r.file ? [r.file] : []));
    const errors = results.flatMap((r) => (r.error ? [r.error] : []));
    setAdditionalContextFiles((prev) =>
      normalizeContextFileOrder([...prev, ...newFiles]),
    );
    setContextUploadErrors(errors);
    if (mdInputRef.current) mdInputRef.current.value = "";
  };

  const deleteContextFile = (id: string) => {
    setAdditionalContextFiles((prev) =>
      normalizeContextFileOrder(prev.filter((file) => file.id !== id)),
    );
  };

  const moveContextFile = (id: string, dir: -1 | 1) => {
    setAdditionalContextFiles((prev) => {
      const sorted = normalizeContextFileOrder(prev);
      const index = sorted.findIndex((file) => file.id === id);
      const target = index + dir;
      if (index < 0 || target < 0 || target >= sorted.length) return sorted;
      const next = sorted.slice();
      [next[index], next[target]] = [next[target], next[index]];
      return normalizeContextFileOrder(next);
    });
  };

  if (!isOpen) return null;

  const currentStrategy = getStrategy(framework);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto shadow-2xl animate-in fade-in zoom-in-95 duration-200">
        <div className="flex justify-between items-center p-5 border-b border-zinc-800 sticky top-0 bg-zinc-900 z-10">
          <h2 className="text-xl font-bold text-white">
            {editingAgent ? "Edit Agent" : "Create New Agent"}
          </h2>
          <button
            aria-label="Close Persona editor"
            onClick={onClose}
            className="p-2 hover:bg-zinc-800 rounded-full text-zinc-400 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-6">
          {saveError && (
            <p role="alert" className="text-red-300 text-sm">
              Save failed. Review the server error and reload on revision
              conflict.
            </p>
          )}
          {/* Identity Section */}
          <div className="flex flex-col sm:flex-row gap-6">
            {/* Avatar Selector */}
            <div className="shrink-0 flex flex-col items-center space-y-3">
              <div
                className={`w-20 h-20 rounded-2xl flex items-center justify-center text-4xl shadow-lg ring-2 ring-zinc-800 overflow-hidden relative ${avatarType === "emoji" ? color : "bg-zinc-800"}`}
              >
                {avatarType === "emoji" ? (
                  <span>{emojiAvatar}</span>
                ) : imageAvatar ? (
                  <img
                    src={imageAvatar}
                    alt="Avatar"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <ImageIcon className="w-8 h-8 text-zinc-500" />
                )}
              </div>

              {/* Toggle Switch */}
              <div className="flex p-1 bg-zinc-800 rounded-lg w-full max-w-[140px]">
                <button
                  type="button"
                  onClick={() => setAvatarType("emoji")}
                  className={`flex-1 flex items-center justify-center py-1.5 rounded text-xs font-medium transition-all ${
                    avatarType === "emoji"
                      ? "bg-zinc-600 text-white shadow"
                      : "text-zinc-400 hover:text-zinc-300"
                  }`}
                  title="Use Emoji"
                >
                  <Smile className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setAvatarType("image")}
                  className={`flex-1 flex items-center justify-center py-1.5 rounded text-xs font-medium transition-all ${
                    avatarType === "image"
                      ? "bg-zinc-600 text-white shadow"
                      : "text-zinc-400 hover:text-zinc-300"
                  }`}
                  title="Upload Image"
                >
                  <ImageIcon className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Action Buttons based on Type */}
              {avatarType === "emoji" ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={generateRandomAvatar}
                    className="text-xs flex items-center gap-1 text-zinc-400 hover:text-zinc-200 px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 transition-colors"
                  >
                    <Shuffle className="w-3 h-3" /> Random
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setColor(
                        AVATAR_COLORS[
                          Math.floor(Math.random() * AVATAR_COLORS.length)
                        ],
                      )
                    }
                    className="w-6 h-6 rounded-full border border-zinc-600 bg-gradient-to-tr from-blue-500 to-purple-500 hover:opacity-80 transition-opacity"
                    title="Change Color"
                  />
                </div>
              ) : (
                <>
                  <input
                    type="file"
                    ref={fileInputRef}
                    accept="image/png,image/jpeg,image/webp"
                    onChange={handleImageUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="text-xs flex items-center gap-1 text-blue-400 hover:text-blue-300 px-3 py-1.5 rounded bg-blue-500/10 hover:bg-blue-500/20 transition-colors border border-blue-500/20"
                  >
                    <Upload className="w-3 h-3" /> Upload
                  </button>
                </>
              )}
            </div>

            {/* Inputs */}
            <div className="flex-1 space-y-4">
              <div>
                <label className="block text-sm font-medium text-zinc-300 mb-1">
                  Name
                </label>
                <input
                  aria-label="Persona Name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                  placeholder="e.g. Code Master"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-zinc-300 mb-1">
                  Description
                </label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                  placeholder="Short role description"
                />
              </div>
            </div>
          </div>

          <div className="border-t border-zinc-800 my-4" />

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-zinc-300 mb-1">
                Groups
              </label>
              <input
                value={groups}
                onChange={(event) => setGroups(event.target.value)}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-white"
                placeholder="umamusume, supervisor"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-zinc-300 mb-1">
                Participation Profile
              </label>
              <textarea
                value={participationProfile}
                onChange={(event) =>
                  setParticipationProfile(event.target.value)
                }
                rows={3}
                className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-white resize-none"
                placeholder="When should this Persona join the conversation?"
              />
              <p className="text-[10px] text-zinc-500 mt-1">
                Used only to decide whether this Persona should participate in a
                turn.
              </p>
            </div>
          </div>

          {/* Model Config */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {modelsByProvider && (
              <label className="text-sm text-zinc-300">
                Supervisor provider
                <select required className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2"
                  value={provider ?? ""} onChange={event => setProvider(event.target.value)}>
                  <option value="">Select a provider</option>
                  {modelsByProvider.google?.length ? <option value="google">Google</option> : null}
                </select>
              </label>
            )}
            <div>
              <label className="block text-sm font-medium text-zinc-300 mb-1">
                Model
              </label>
              <div className="relative">
                <select
                  aria-label="Model"
                  value={model}
                  onChange={(e) => {
                    const selected = e.target.value;
                    const capability = getGeminiModelCapability(selected);
                    setModel(selected);
                    setThinkingLevel(capability?.defaultThinkingLevel);
                    setThinkingBudget(capability ? undefined : selected === ModelType.GEMINI_2_5_PRO ? 128 : 0);
                  }}
                  className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50 appearance-none"
                >
                  {(allowedModels
                    ? [
                        ...new Set([
                          ...allowedModels,
                          ...(model ? [model] : []),
                        ]),
                      ].map((value) => ({ value, label: value }))
                    : MODEL_OPTIONS
                  ).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="border border-zinc-800 rounded-lg p-3 bg-zinc-900/50">
              <label className="flex items-center gap-2 text-sm font-medium text-zinc-300 mb-2">
                <Brain className="w-4 h-4 text-purple-400" />
                {modelCapability ? "Reasoning level" : "Reasoning budget"}
              </label>
              {modelCapability ? (
                <>
                  <select aria-label="Reasoning level" className="w-full bg-zinc-950 border border-zinc-700 rounded p-2"
                    value={thinkingLevel ?? modelCapability.defaultThinkingLevel}
                    onChange={(e) => setThinkingLevel(e.target.value as GeminiThinkingLevel)}>
                    {modelCapability.thinkingLevels.map((level) => <option key={level} value={level}>{level}</option>)}
                  </select>
                  <p className="text-[10px] text-zinc-500 mt-1">Default: {modelCapability.defaultThinkingLevel}. Low reduces reasoning; it does not disable it.</p>
                </>
              ) : (
                <>
                  <input aria-label="Reasoning budget" type="number" min="0" max="32768"
                    value={thinkingBudget ?? ""} placeholder="Provider default"
                    onChange={(e) => setThinkingBudget(e.target.value === "" ? undefined : Number(e.target.value))}
                    className="w-full bg-zinc-950 border border-zinc-700 rounded p-2" />
                  <p className="text-[10px] text-zinc-500 mt-1">Numeric controls require a compatible Gemini 2.5 model and must fit the output cap. Leave blank to use the provider default.</p>
                </>
              )}
            </div>
          </div>

          <label className="block text-sm text-zinc-300">
            既定の長期参照
            <select aria-label="Persona context mode" value={contextMode}
              onChange={event => setContextMode(event.target.value as ContextMode | "")}
              className="mt-2 block w-full bg-zinc-800 rounded p-2">
              <option value="">Roomの既定値</option>
              <ContextModeOptions />
            </select>
          </label>

          <label className="block text-sm text-zinc-300">
            会話履歴の圧縮
            <select aria-label="Persona summary mode" value={summaryMode}
              onChange={event => setSummaryMode(event.target.value as "off" | "auto" | "")}
              className="mt-2 block w-full bg-zinc-800 rounded p-2">
              <option value="">Roomの既定値</option>
              <option value="off">OFF — 原文を使用</option>
              <option value="auto">自動 — 長い履歴を要約</option>
            </select>
          </label>

          {/* Memory Window Config */}
          <div className="border border-zinc-800 rounded-lg p-3 bg-zinc-900/50">
            <div className="flex items-center justify-between mb-2">
              <label className="flex items-center gap-2 text-sm font-medium text-zinc-300">
                <History className="w-4 h-4 text-sky-400" />
                Memory Window
              </label>
              <span className="text-xs font-mono text-zinc-500">
                {historyWindow > 0
                  ? `last ${historyWindow} msgs`
                  : "Host bounded default"}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-2">
              {[0, 8, 16, 32, 64].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setHistoryWindow(n)}
                  className={`
                    px-2 py-1.5 rounded-lg text-xs font-medium border transition-all
                    ${
                      historyWindow === n
                        ? "bg-sky-500/10 text-sky-300 border-sky-500/30"
                        : "bg-zinc-900 text-zinc-400 border-zinc-800 hover:bg-zinc-800"
                    }
                  `}
                >
                  {n === 0 ? "Default" : n}
                </button>
              ))}
            </div>
            <label
              className={`flex items-center gap-2 mt-3 text-xs ${historyWindow > 0 ? "text-zinc-300 cursor-pointer" : "text-zinc-600 cursor-not-allowed"}`}
            >
              <input
                type="checkbox"
                checked={pinFirstMessage}
                disabled={historyWindow === 0}
                onChange={(e) => setPinFirstMessage(e.target.checked)}
                className="accent-sky-500 disabled:opacity-50"
              />
              Always keep the first user message
            </label>
            <p className="text-[10px] text-zinc-500 mt-1">
              Limits how many recent messages this agent sees per turn (per
              room). Reduces token usage in long conversations.
            </p>
          </div>

          {/* Framework Strategy Config */}
          <div className="border border-zinc-800 rounded-lg p-3 bg-zinc-900/30">
            <label className="flex items-center gap-2 text-sm font-medium text-zinc-300 mb-2">
              <Cpu className="w-4 h-4 text-teal-400" />
              Agent Framework / Strategy
            </label>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {FRAMEWORK_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setFramework(opt.value)}
                  className={`
                     px-3 py-2 rounded-lg text-xs font-medium border transition-all text-left
                     ${
                       framework === opt.value
                         ? "bg-teal-500/10 text-teal-300 border-teal-500/30"
                         : "bg-zinc-900 text-zinc-400 border-zinc-800 hover:bg-zinc-800"
                     }
                   `}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="text-[10px] text-zinc-500 mt-2">
              {currentStrategy.description}
            </p>
          </div>

          {/* System Prompt */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="block text-sm font-medium text-zinc-300">
                System Instructions (Manual)
              </label>
            </div>
            <textarea
              value={systemInstruction}
              onChange={(e) => setSystemInstruction(e.target.value)}
              rows={4}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-lg px-3 py-2 text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-blue-500/50 font-mono text-sm resize-none"
              placeholder="How should this agent behave?"
            />

            {editingAgent?.importedSystemInstruction && (
              <details className="mt-3 text-xs text-zinc-400">
                <summary>
                  Preserved imported instructions ·{" "}
                  {editingAgent.importedSystemInstructionFileName ||
                    "legacy instructions"}
                </summary>
                <pre className="whitespace-pre-wrap break-words max-h-40 overflow-auto mt-2">
                  {editingAgent.importedSystemInstruction}
                </pre>
              </details>
            )}
            {/* Additional Context File Upload */}
            <div className="mt-4">
              {savedContextAttachments.length > 0 && (
                <div className="space-y-2 text-sm">
                  <p className="text-zinc-400">Saved context attachments</p>
                  {savedContextAttachments.map((file) => (
                    <div key={file.id} className="flex justify-between gap-3">
                      <a href={file.url} download className="text-blue-300">
                        {file.name}
                      </a>
                      <button
                        type="button"
                        onClick={() => onRemoveSavedContext?.(file.id)}
                      >
                        Remove from Persona
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <AgentContextFileList
                files={additionalContextFiles}
                errors={contextUploadErrors}
                onAdd={() => mdInputRef.current?.click()}
                onDelete={deleteContextFile}
                onMove={moveContextFile}
              />
              <input
                type="file"
                multiple
                accept=".md,.markdown,.txt"
                className="hidden"
                ref={mdInputRef}
                onChange={handleMdUpload}
              />
            </div>
          </div>

          <SubAgentConfigPanel
            allowedModels={allowedModels}
            modelsByProvider={modelsByProvider}
            policy={subAgentPolicy}
            workers={subAgents}
            onPolicyChange={setSubAgentPolicy}
            onWorkersChange={setSubAgents}
          />

          <div className="pt-2">
            <button
              type="submit"
              disabled={saving}
              className="w-full bg-white text-black font-semibold py-2.5 rounded-lg hover:bg-zinc-200 transition-colors"
            >
              {editingAgent ? "Save Changes" : "Create Agent"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default AgentModal;
