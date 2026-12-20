import { createOllamaChatProvider, createProviderFromModel, echoModel } from "@future-agi/omega-core";

/** Build the Omega ModelProvider matching OMEGA_MODEL (echo, ollama:model, or vendor:model). */
export function buildModelProvider(modelSpec, env = process.env) {
  const normalized = (modelSpec || "echo").trim();
  if (normalized === "echo") {
    return echoModel("echo");
  }
  if (normalized.startsWith("ollama:")) {
    const model = normalized.slice("ollama:".length);
    const numCtx = Number(env.OLLAMA_NUM_CTX) || 32_768;
    return createOllamaChatProvider({
      id: normalized,
      model,
      baseUrl: env.OLLAMA_HOST?.trim() || "http://localhost:11434",
      numCtx,
      think: env.OLLAMA_THINK === "true",
    });
  }
  return createProviderFromModel(normalized, { env });
}
