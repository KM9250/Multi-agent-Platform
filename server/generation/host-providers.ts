import type { ModelsByProvider } from "../../shared/app-contracts/index.ts";
import { AuthError } from "../auth/authorization.ts";
import { isTextWorkerModel } from "../../shared/model-capabilities.ts";
import { FakeProvider, GeminiProvider, UnavailableProvider, type ProviderAdapter } from "./provider.ts";
import { AnthropicProvider, OpenAIProvider } from "./text-providers.ts";

const keyVariables = {
  google: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
} as const;

export function mixedModelCatalog(env: NodeJS.ProcessEnv): ModelsByProvider {
  const invalid = () => new AuthError("PROVIDER_CONFIGURATION_REQUIRED", 500);
  if (env.MAP_MODELS !== undefined || env.MAP_DEFAULT_PROVIDER !== "google" ||
      !env.MAP_PROVIDER_MODELS_JSON || env.MAP_PROVIDER_MODELS_JSON.length > 4096)
    throw invalid();
  let catalog: unknown;
  try { catalog = JSON.parse(env.MAP_PROVIDER_MODELS_JSON); }
  catch { throw invalid(); }
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) throw invalid();

  const result: ModelsByProvider = {};
  for (const [provider, models] of Object.entries(catalog)) {
    if ((provider !== "google" && provider !== "openai" && provider !== "anthropic") ||
        !/^[!-~]+$/.test(env[keyVariables[provider]] ?? "") || !Array.isArray(models) || !models.length ||
        new Set(models).size !== models.length)
      throw invalid();
    if (models.some(model => typeof model !== "string" || (provider === "google"
      ? !["gemini-4-hydrogen", "gemini-3.1-flash-lite"].includes(model)
      : !isTextWorkerModel(provider, model)))) throw invalid();
    result[provider] = models;
  }
  if (!result.google?.includes(env.MAP_DEFAULT_MODEL ?? "")) throw invalid();
  return result;
}

export function generationProviders(
  config: { providerMode: string; allowedModels: string[]; modelsByProvider?: ModelsByProvider },
  env: NodeJS.ProcessEnv,
): { provider: ProviderAdapter; providers?: ReadonlyMap<string, ProviderAdapter> } {
  if (config.providerMode === "fake") return { provider: new FakeProvider() };
  if (config.providerMode === "unavailable") return { provider: new UnavailableProvider() };
  if (config.providerMode === "gemini")
    return { provider: new GeminiProvider({ apiKey: env.GEMINI_API_KEY!, allowedModels: config.allowedModels }) };

  const models = config.modelsByProvider;
  if (config.providerMode !== "multi" || !models?.google?.length)
    throw new AuthError("PROVIDER_CONFIGURATION_REQUIRED", 500);
  const provider = new GeminiProvider({ apiKey: env.GEMINI_API_KEY!, allowedModels: models.google });
  const providers = new Map<string, ProviderAdapter>([[provider.name, provider]]);
  if (models.openai)
    providers.set("openai", new OpenAIProvider({ apiKey: env.OPENAI_API_KEY!, allowedModels: models.openai }));
  if (models.anthropic)
    providers.set("anthropic", new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY!, allowedModels: models.anthropic }));
  return { provider, providers };
}
