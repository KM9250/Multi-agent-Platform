import { appendFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AppDatabase } from "../server/app-data/db.ts";
import { AuthorizationPolicy } from "../server/auth/authorization.ts";
import { ConversationRepository } from "../server/app-data/repository.ts";
import { GenerationCoordinator } from "../server/generation/coordinator.ts";
import { FakeProvider } from "../server/generation/provider.ts";

const [root, boundary, runId] = process.argv.slice(2);
function stop(name: string) {
  if (boundary !== name) return;
  writeSync(1, "BOUNDARY\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
const app = new AppDatabase({ root });
const policy = new AuthorizationPolicy(app);
const repository = new ConversationRepository(app, policy);
const provider = new FakeProvider(request => {
  appendFileSync(join(root, "summary-dispatch-count"), `${request.purpose}\n`, { mode: 0o600 });
  stop("providerSent");
  return {
    text: request.purpose === "summary"
      ? JSON.stringify({ items: [{ kind: "context", text: "Synthetic history compression.", sourceAliases: ["H1"] }] })
      : "Synthetic answer.",
    finish: "STOP",
    usage: { completeness: "COMPLETE", inputTokens: 100, outputTokens: 30, totalTokens: 130, semantics: "synthetic-crash" },
  };
});
const hooks = Object.fromEntries([
  "beforeIntentCommit", "afterIntentCommit", "afterProviderResponse", "beforeResultCommit", "afterResultCommit",
].map(name => [name, () => stop(name)]));
const generation = new GenerationCoordinator(app, repository, policy, { provider, defaultModel: "synthetic", hooks });
await generation.execute(runId);
await generation.shutdown();
app.close();
