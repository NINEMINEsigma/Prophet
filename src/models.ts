export const protocols = {
  "openai-chat": { label: "OpenAI Chat Completions", endpoint: "https://api.openai.com/v1/chat/completions", path: "/v1/chat/completions" },
  "openai-responses": { label: "OpenAI Responses", endpoint: "https://api.openai.com/v1/responses", path: "/v1/responses" },
  anthropic: { label: "Anthropic Messages", endpoint: "https://api.anthropic.com/v1/messages", path: "/v1/messages" },
} as const;

export type Protocol = keyof typeof protocols;

export interface ModelDraft {
  readonly label: string;
  readonly protocol: Protocol;
  readonly endpoint: string;
  readonly useFullUrl?: boolean;
  readonly model: string;
  readonly notes?: string;
  readonly maxOutput?: number;
  readonly contextWindow?: number;
  readonly reasoningEffort?: string;
  readonly thinkingBudget?: number;
  readonly includeUsage?: boolean;
  readonly parametersEnabled?: boolean;
  readonly parameters?: Record<string, unknown>;
}

export interface Model extends ModelDraft {
  readonly id: string;
  readonly credentialId?: string;
}

export interface Credentials {
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly headersEnabled?: boolean;
}

export function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) {
    throw new Error(`${label} must be nonempty single-line text.`);
  }
  return value.trim();
}

export function endpointUrl(value: unknown): string {
  const address = requiredText(value, "Endpoint");
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error("Enter a complete endpoint URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The endpoint must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.hash) {
    throw new Error("Keep authentication in the model's credentials. Enter an endpoint without a fragment.");
  }
  return address;
}

export function requestUrl(model: ModelDraft): string {
  if (model.useFullUrl !== false) return model.endpoint;
  const url = new URL(model.endpoint);
  const base = url.pathname.replace(/\/+$/, "");
  const path = protocols[model.protocol].path;
  url.pathname = base + (/\/v\d+$/.test(base) ? path.slice(3) : path);
  return url.href;
}

function positiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive whole number within JavaScript's safe integer range.`);
  }
  return value;
}

export function modelDraft(value: unknown): ModelDraft {
  const raw = asObject(value);
  const { protocol, useFullUrl, includeUsage, parameters, parametersEnabled } = raw;
  if (typeof protocol !== "string" || !Object.hasOwn(protocols, protocol)) {
    throw new Error("Choose a supported model protocol.");
  }
  if (includeUsage !== undefined && typeof includeUsage !== "boolean") {
    throw new Error("includeUsage must be true or false.");
  }
  if (useFullUrl !== undefined && typeof useFullUrl !== "boolean") {
    throw new Error("Choose whether this is a full request URL.");
  }
  if (parameters !== undefined && asObject(parameters) !== parameters) {
    throw new Error("Request parameters must be a JSON object.");
  }
  if (parametersEnabled !== undefined && typeof parametersEnabled !== "boolean") {
    throw new Error("Choose whether to enable extra parameters.");
  }
  return {
    label: requiredText(raw.label, "Display name"),
    protocol: protocol as Protocol,
    endpoint: endpointUrl(raw.endpoint),
    useFullUrl,
    model: requiredText(raw.model, "Model identifier"),
    notes: typeof raw.notes === "string" ? raw.notes : undefined,
    maxOutput: positiveInteger(raw.maxOutput, "Maximum output"),
    contextWindow: positiveInteger(raw.contextWindow, "Context window"),
    reasoningEffort: raw.reasoningEffort === undefined ? undefined : requiredText(raw.reasoningEffort, "Reasoning effort"),
    thinkingBudget: positiveInteger(raw.thinkingBudget, "Thinking budget"),
    includeUsage,
    parametersEnabled,
    parameters: parameters as ModelDraft["parameters"],
  };
}

export function credentials(value: unknown): Credentials {
  const raw = asObject(value);
  const apiKey = raw.apiKey === undefined ? undefined : requiredText(raw.apiKey, "API key");
  if (apiKey) {
    try {
      new Headers({ "x-api-key": apiKey });
    } catch {
      throw new Error("The API key contains characters that are invalid in an HTTP header.");
    }
  }
  if (raw.headers !== undefined && asObject(raw.headers) !== raw.headers) {
    throw new Error("Custom headers must be a JSON object.");
  }
  const headers = new Headers();
  const names = new Set<string>();
  for (const [name, header] of Object.entries(asObject(raw.headers))) {
    const normalized = name.toLowerCase();
    if (typeof header !== "string" || names.has(normalized)) {
      throw new Error("Enter valid, unique custom request headers with string values.");
    }
    try {
      headers.set(name, header);
    } catch {
      throw new Error("A custom header has an invalid name or value.");
    }
    names.add(normalized);
  }
  return { apiKey, headers: Object.fromEntries(headers), ...(raw.headersEnabled === false && { headersEnabled: false }) };
}
