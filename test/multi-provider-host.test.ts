import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hostConfiguration } from "../server/main.ts";
import { generationProviders } from "../server/generation/host-providers.ts";

const catalog = {
  google: ["gemini-4-hydrogen", "gemini-3.1-flash-lite"],
  openai: ["gpt-6-luna", "gpt-6.1-terra"],
  anthropic: ["claude-haiku-5-5"],
};
const prices = JSON.parse(readFileSync(new URL("../docs/multi-provider-pricing-2026-12-04.json", import.meta.url), "utf8"));
const configEnv = {
  MAP_DATA_ROOT: "/tmp/map-multi-host-config-only",
  MAP_ORIGIN: "https://example.test",
  MAP_TRUST_LOOPBACK_PROXY: "1",
  MAP_PROVIDER: "multi",
  MAP_PROVIDER_MODELS_JSON: JSON.stringify(catalog),
  MAP_DEFAULT_PROVIDER: "google",
  MAP_DEFAULT_MODEL: "gemini-4-hydrogen",
  MAP_MODEL_PRICING_JSON: JSON.stringify(prices),
  GEMINI_API_KEY: "mock-google-key",
  OPENAI_API_KEY: "mock-openai-key",
  ANTHROPIC_API_KEY: "mock-anthropic-key",
};

test("production multi-provider settings construct only the explicitly selected transports", () => {
  const config = hostConfiguration(configEnv);
  const { provider, providers } = generationProviders(config, configEnv);
  assert.deepEqual(config.modelsByProvider, catalog);
  assert.equal(provider, providers?.get("google"));
  assert.deepEqual([...providers!.keys()], Object.keys(catalog));
  for (const [owner, models] of Object.entries(catalog)) {
    for (const model of models) {
      for (const [name, adapter] of providers!)
        assert.equal(adapter.supports(model), name === owner);
    }
  }
  assert.doesNotMatch(JSON.stringify(config), /mock-(google|openai|anthropic)-key/);
});

test("mixed mode requires valid explicit routes, a primary and each enabled provider's credentials", () => {
  const invalid = { code: "PROVIDER_CONFIGURATION_REQUIRED" };
  for (const key of ["MAP_PROVIDER_MODELS_JSON", "MAP_DEFAULT_PROVIDER", "MAP_DEFAULT_MODEL",
    "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"])
    assert.throws(() => hostConfiguration({ ...configEnv, [key]: undefined }), invalid);
  for (const value of ["{", "null", JSON.stringify({ ...catalog, openai: ["gpt-6-luna", "gpt-6-luna"] }),
    JSON.stringify({ google: catalog.openai }), JSON.stringify({ ...catalog, anthropic: ["gpt-6-luna"] }),
    JSON.stringify({ ...catalog, google: ["gemini-decision-1"] }), JSON.stringify({ ...catalog, jev: ["jev"] })])
    assert.throws(() => hostConfiguration({ ...configEnv, MAP_PROVIDER_MODELS_JSON: value }), invalid);
  assert.throws(() => hostConfiguration({ ...configEnv, ANTHROPIC_API_KEY: "mock\ninvalid" }), invalid);
  assert.throws(() => hostConfiguration({ ...configEnv, MAP_DEFAULT_PROVIDER: "openai" }), invalid);
  assert.throws(() => hostConfiguration({ ...configEnv, MAP_DEFAULT_MODEL: "gpt-6-luna" }), invalid);
  assert.throws(() => hostConfiguration({ ...configEnv, MAP_MODELS: catalog.google.join(",") }), invalid);
  assert.throws(() => hostConfiguration({ ...configEnv, MAP_PROVIDER: "gemini" }), { code: "INVALID_CONFIGURATION" });

  const one = { google: [configEnv.MAP_DEFAULT_MODEL] };
  const env = { ...configEnv, MAP_PROVIDER_MODELS_JSON: JSON.stringify(one),
    MAP_MODEL_PRICING_JSON: JSON.stringify({ [configEnv.MAP_DEFAULT_MODEL]: prices[configEnv.MAP_DEFAULT_MODEL] }),
    OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
  assert.deepEqual([...generationProviders(hostConfiguration(env), env).providers!.keys()], ["google"]);
});

test("mixed mode requires a complete per-model price snapshot in one explicit currency", () => {
  const missingLuna = { ...prices };
  delete missingLuna["gpt-6-luna"];
  const noCurrency = Object.fromEntries(Object.entries(prices).map(([model, value]) =>
    [model, { ...(value as object), currency: undefined }]));
  assert.throws(() => hostConfiguration({ ...configEnv, MAP_MODEL_PRICING_JSON: undefined }), { code: "MODEL_PRICING_REQUIRED" });
  for (const schedules of [missingLuna, noCurrency,
    { ...prices, ["claude-haiku-5-5"]: { ...prices["claude-haiku-5-5"], currency: "JPY" } },
    { ...prices, ["gpt-6.1-terra"]: { ...prices["gpt-6.1-terra"], cacheWriteMicrosPerMillion: undefined } },
    { ...prices, unknown: prices["gpt-6-luna"] }])
    assert.throws(() => hostConfiguration({ ...configEnv, MAP_MODEL_PRICING_JSON: JSON.stringify(schedules) }), { code: "INVALID_MODEL_PRICING" });
});
