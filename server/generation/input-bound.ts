import type { ProviderRequest } from "./provider.ts";
import { GenerationError } from "./types.ts";

/**
 * Pre-dispatch admission for standard text pricing. Count every UTF-8 byte
 * as a token, with space for role/message wrappers and provider framing.
 * Inline media has separate tokenization and rates.
 */
export function boundTextInputTokens(systemInstruction: string, contents: ProviderRequest["contents"]): number {
  let tokens = 256 + Buffer.byteLength(systemInstruction, "utf8");
  for (const turn of contents) {
    tokens += 64;
    for (const part of turn.parts) {
      if (!("text" in part)) throw new GenerationError("TEXT_INPUT_REQUIRED", 409);
      tokens += 32 + Buffer.byteLength(part.text, "utf8");
    }
  }
  return tokens;
}
