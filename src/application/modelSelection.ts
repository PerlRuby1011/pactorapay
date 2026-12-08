import type { Config } from '../config.ts';
import type { AgentModel } from '../domain/interfaces.ts';
import { RuleBasedModel } from '../adapters/model/ruleBased.ts';
import { ClaudeModel } from '../adapters/model/claude.ts';
import { OpenAICompatibleModel, listOpenAICompatibleModels } from '../adapters/model/openaiCompatible.ts';

export interface ModelChoice {
  model: AgentModel;
  /** Plain-language reason, shown in the UI and logs, so a fallback is never silent. */
  reason: string;
}

const localLlm = (cfg: Config) =>
  new OpenAICompatibleModel({
    baseUrl: cfg.llmBaseUrl,
    model: cfg.llmModel,
    apiKey: cfg.secrets.llmApiKey,
    timeoutMs: cfg.llmTimeoutMs,
    maxTokens: cfg.llmMaxTokens,
    reasoningEffort: cfg.llmReasoningEffort,
  });

/** Deterministic choice without network access (explicit modes only; `auto` resolves to the labelled fallback). */
export function modelForMode(cfg: Config): ModelChoice {
  switch (cfg.agentMode) {
    case 'local-llm':
      return { model: localLlm(cfg), reason: `AGENT_MODE=local-llm (${cfg.llmModel} at ${cfg.llmBaseUrl})` };
    case 'claude':
      return {
        model: new ClaudeModel({ model: cfg.anthropicModel, effort: cfg.agentEffort }),
        reason: 'AGENT_MODE=claude (optional paid model)',
      };
    case 'rule':
      return { model: new RuleBasedModel(), reason: 'AGENT_MODE=rule (labelled no-AI fallback)' };
    case 'auto':
      return {
        model: new RuleBasedModel(),
        reason: 'AGENT_MODE=auto not yet probed; labelled no-AI fallback',
      };
  }
}

/**
 * Free-first selection. `auto` uses the free local OpenAI-compatible model when the endpoint is reachable and
 * serves the configured model; otherwise it uses the labelled rule-based fallback and says why. Paid Claude is
 * used only when explicitly configured.
 */
export async function selectAgentModel(cfg: Config): Promise<ModelChoice> {
  if (cfg.agentMode !== 'auto') return modelForMode(cfg);
  const models = await listOpenAICompatibleModels(cfg.llmBaseUrl, cfg.secrets.llmApiKey);
  if (models === null)
    return {
      model: new RuleBasedModel(),
      reason: `No local LLM endpoint reachable at ${cfg.llmBaseUrl}; using the labelled no-AI fallback`,
    };
  if (!models.includes(cfg.llmModel))
    return {
      model: new RuleBasedModel(),
      reason: `Local LLM endpoint reachable but model "${cfg.llmModel}" is not available (found: ${models.slice(0, 5).join(', ') || 'none'}); using the labelled no-AI fallback`,
    };
  return { model: localLlm(cfg), reason: `Free local LLM ${cfg.llmModel} found at ${cfg.llmBaseUrl}` };
}
