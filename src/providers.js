import { createProviderFromModel, echoModel } from "@future-agi/omega-core";

/** Build the Omega ModelProvider matching OMEGA_MODEL (echo or vendor:model). */
export function buildModelProvider(modelSpec, env = process.env) {
  const normalized = (modelSpec || "echo").trim();
  if (normalized === "echo") {
    return echoModel("echo");
  }
  return createProviderFromModel(normalized, { env });
}
