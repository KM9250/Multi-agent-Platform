import { execFileSync } from "node:child_process";
import { devCases } from "./dataset.ts";
import { runGenerationCase } from "./flow.ts";
import { recordSyntheticRun } from "./metrics.ts";

if (process.argv.length > 2) throw new Error("eval:neutral-baseline takes no arguments");
const codeSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const workingTreeDirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).length > 0;

for (const item of devCases) {
  for (const variant of ["N0", "N1"] as const) {
    const observation = await runGenerationCase(item, variant, codeSha);
    const record = recordSyntheticRun(observation);
    process.stdout.write(JSON.stringify({ ...record, working_tree_dirty: workingTreeDirty }) + "\n");
    if (record.failure !== null) process.exitCode = 1;
  }
}
