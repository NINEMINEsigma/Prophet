import { DatabaseSync } from "node:sqlite";
import { asObject, credentials, modelDraft, type Credentials, type ModelDraft } from "./models";

export interface ImportedModel {
  model: ModelDraft;
  secret?: Credentials;
}

function readObject(value: unknown, label: string) {
  try {
    const parsed: unknown = JSON.parse(String(value));
    if (asObject(parsed) === parsed) return parsed as Record<string, unknown>;
  } catch {
    // JSON parser errors can contain a fragment of the source value.
  }
  throw new Error(`${label} must be a valid JSON object.`);
}

export function readCursorModels(filename: string) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1000;");
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'model_configs'").get();
    if (table?.type !== "table") throw new Error("This file has no local-cursor-server model table.");
    const rows = db.prepare(`
      SELECT display_name, model_type, base_url, use_full_url, model_id, reasoning_effort, openai_endpoint,
        openai_extra_params_enabled, openai_extra_params_json, anthropic_extra_params_enabled,
        anthropic_extra_params_json, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
        context_window_tokens, tooltip_data, thinking_budget_tokens, api_key, custom_headers_enabled, custom_headers_json
      FROM model_configs ORDER BY sort_order, display_name
    `).iterate();
    const items: ImportedModel[] = [];
    const issues = new Map<string, number>();
    const report = (reason: string) => issues.set(reason, (issues.get(reason) ?? 0) + 1);
    for (const row of rows) {
      try {
        if (row.model_type !== "openai" && row.model_type !== "anthropic") {
          throw new Error("Unsupported model protocol.");
        }
        const protocol = row.model_type === "anthropic" ? "anthropic"
          : row.openai_endpoint === "/v1/chat/completions" ? "openai-chat" : "openai-responses";
        const anthropic = protocol === "anthropic";
        const parametersEnabled = Boolean(anthropic ? row.anthropic_extra_params_enabled : row.openai_extra_params_enabled);
        const extra = anthropic ? row.anthropic_extra_params_json : row.openai_extra_params_json;
        const model = modelDraft({
          label: row.display_name,
          protocol,
          endpoint: row.base_url,
          useFullUrl: Boolean(row.use_full_url),
          model: row.model_id,
          notes: row.tooltip_data || undefined,
          maxOutput: (anthropic ? row.anthropic_max_tokens ?? row.max_completion_tokens : row.max_completion_tokens) ?? undefined,
          contextWindow: row.context_window_tokens ?? undefined,
          reasoningEffort: (anthropic ? row.anthropic_thinking_effort : row.reasoning_effort) || undefined,
          thinkingBudget: anthropic ? row.thinking_budget_tokens ?? undefined : undefined,
          parametersEnabled,
          parameters: extra ? readObject(extra, "Request parameters") : undefined,
        });
        let apiKey: string | undefined;
        let headers: Credentials["headers"];
        try {
          apiKey = credentials({ apiKey: row.api_key || undefined }).apiKey;
        } catch {
          report("An invalid API key was omitted.");
        }
        if (row.custom_headers_json) {
          try {
            headers = credentials({ headers: readObject(row.custom_headers_json, "Custom headers") }).headers;
          } catch {
            if (row.custom_headers_enabled) report("Invalid custom headers were omitted.");
          }
        }
        items.push({
          model,
          secret: apiKey || (headers && Object.keys(headers).length)
            ? credentials({ apiKey, headers, headersEnabled: Boolean(row.custom_headers_enabled) }) : undefined,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Could not read the model configuration.";
        report(`Skipped a model profile. ${reason}`);
      }
    }
    return { items, issues };
  } finally {
    db.close();
  }
}
