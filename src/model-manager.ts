import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type { CallLog, ModelCallKind } from "./call-record";
import { parseTitle, titlePrompt } from "./chat-title";
import { updateProphetSetting } from "./configuration";
import { requireContext } from "./context";
import { t } from "./i18n";
import { readCursorModels, type ImportedModel } from "./import-cursor";
import { decodeProfiles, encodeProfiles, planModelImport, type ModelChange } from "./model-import";
import { asObject, credentials, endpointUrl, modelDraft, protocols, type Credentials, type Model, type ModelDraft } from "./models";
import { discoverModels, generate, providerDefaults, type Generation, type Message, type Usage } from "./provider";
import type { Store } from "./store";

type Purpose = "chat" | "inline";
const detailedLoggingPreference = "provider.detailedLogging";

export interface ModelTestResult {
  firstTextMs: number | undefined;
  durationMs: number;
  outputTokens: number;
  tokensEstimated: boolean;
  tokensPerSecond: number;
  output: string;
}

export function providerTimeouts(): Pick<Generation, "timeoutMs" | "idleTimeoutMs"> {
  const config = vscode.workspace.getConfiguration("prophet.provider");
  const milliseconds = (key: string, fallback: number) => {
    const value = config.get<number>(key, fallback / 1000);
    if (!Number.isInteger(value) || value < 0 || value * 1000 > 2_147_483_647) {
      throw new Error(`prophet.provider.${key} must be a whole number from 0 to 2,147,483 seconds.`);
    }
    return value * 1000;
  };
  return {
    timeoutMs: milliseconds("requestTimeoutSeconds", providerDefaults.timeoutMs),
    idleTimeoutMs: milliseconds("streamIdleTimeoutSeconds", providerDefaults.idleTimeoutMs),
  };
}

export class ModelManager implements vscode.Disposable {
  private readonly shutdown = new AbortController();

  constructor(
    private readonly store: Store,
    private readonly secrets: vscode.SecretStorage,
    private readonly changed: () => void,
  ) {}

  dispose() {
    this.shutdown.abort();
  }

  list() {
    return this.store.models();
  }

  selected(purpose: Purpose): Model | undefined {
    const models = this.store.models();
    const id = this.store.preference(purpose);
    return models.find(model => model.id === id) ?? (purpose === "chat" ? models[0] : undefined);
  }

  select(purpose: Purpose, id: string) {
    if (!this.store.models().some(model => model.id === id)) return;
    this.store.setPreference(purpose, id);
    this.changed();
  }

  async secret(model: Model): Promise<Credentials> {
    if (!model.credentialId) return {};
    const raw = await this.secrets.get(model.credentialId);
    if (!raw) throw new Error("This model's credentials are missing. Set them in Prophet: Manage Models.");
    return credentials(JSON.parse(raw));
  }

  detailedLogging() {
    const saved = this.store.preference(detailedLoggingPreference);
    return saved === undefined
      ? vscode.workspace.getConfiguration("prophet.provider").get<boolean>("detailedLogging", false)
      : saved === "true";
  }

  setDetailedLogging(enabled: boolean) {
    this.store.setPreference(detailedLoggingPreference, String(enabled));
  }

  callLog(kind: ModelCallKind, turn?: string): CallLog {
    return {
      detailed: this.detailedLogging(),
      save: (call, payload) => {
        if (!this.shutdown.signal.aborted) this.store.recordModelCall(kind, call, payload, turn);
      },
    };
  }

  async run(
    kind: "inline" | "commit", model: Model,
    messages: readonly Message[], system: string, options: Generation = {},
  ) {
    return (await this.request(kind, model, () => this.secret(model), messages, system, options)).text;
  }

  async generateTitle(model: Model, input: string) {
    const titleTimeoutMs = 20_000;
    const configuredTimeout = providerTimeouts().timeoutMs;
    const result = await this.request("title", model, () => this.secret(model), [{ role: "user", content: input }], titlePrompt, {
      timeoutMs: Math.min(configuredTimeout || titleTimeoutMs, titleTimeoutMs),
    });
    return result.stopReason ? undefined : parseTitle(result.text);
  }

  private async request(
    kind: Exclude<ModelCallKind, "chat">, model: ModelDraft, authenticate: () => Promise<Credentials>,
    messages: readonly Message[], system: string, options: Generation,
  ) {
    const started = Date.now();
    const signal = options.signal ? AbortSignal.any([options.signal, this.shutdown.signal]) : this.shutdown.signal;
    let status: "complete" | "cancelled" | "failed" = "failed";
    let usage: Usage = {};
    try {
      requireContext(messages, system, model.contextWindow);
      const result = await generate(model, await authenticate(), messages, system, {
        ...providerTimeouts(), ...options, signal,
        callLog: this.callLog(kind),
        onUsage: counts => { usage = counts; options.onUsage?.(counts); },
      });
      status = "complete";
      return result;
    } catch (error) {
      if (signal.aborted) status = "cancelled";
      throw error;
    } finally {
      if (!this.shutdown.signal.aborted) {
        this.store.recordCall({ kind, modelLabel: model.label, status, usage, duration: Date.now() - started });
      }
    }
  }

  async useForInline(model: Model) {
    this.select("inline", model.id);
    const config = vscode.workspace.getConfiguration("prophet");
    if (!config.get("inline.enabled")) {
      const enabled = await vscode.window.showInformationMessage(t("inline.enableAutomatic"), t("inline.enable"));
      if (!enabled) return false;
      await updateProphetSetting("inline.enabled", true);
    }
    return true;
  }

  async saveProfile(value: unknown, previous?: Model) {
    const { model, secret } = this.readProfile(value);
    const raw = previous?.credentialId ? await this.secrets.get(previous.credentialId) : undefined;
    const stored = raw ? credentials(JSON.parse(raw)) : undefined;
    const [saved] = await this.save([{ model, secret: isDeepStrictEqual(stored, secret) ? undefined : secret, previous }]);
    this.changed();
    return saved.id;
  }

  async testProfile(value: unknown, signal: AbortSignal): Promise<ModelTestResult> {
    const { model, secret } = this.readProfile(value);
    // Match the reference project's connectivity test deadline.
    const testTimeoutMs = 45_000;
    const configuredTimeout = providerTimeouts().timeoutMs;
    const started = performance.now();
    let firstTextMs: number | undefined;
    const result = await this.request("test", model, async () => secret, [{
      role: "user",
      content: "Output the numbers 1 through 120 separated by a single space. No commas, no newlines, no explanation.",
    }], "", {
      signal,
      timeoutMs: Math.min(configuredTimeout || testTimeoutMs, testTimeoutMs),
      onText: delta => {
        if (delta.trim()) firstTextMs ??= Math.round(performance.now() - started);
      },
    });
    const elapsed = performance.now() - started;
    const tokensEstimated = !result.usage.output;
    const outputTokens = result.usage.output || (result.text.match(/\S+/gu)?.length ?? 0);
    return {
      firstTextMs,
      durationMs: Math.round(elapsed),
      outputTokens,
      tokensEstimated,
      tokensPerSecond: elapsed > 0 ? outputTokens * 1000 / elapsed : 0,
      output: result.text,
    };
  }

  async discoverProfile(value: unknown, signal: AbortSignal) {
    const raw = asObject(value);
    if (typeof raw.protocol !== "string" || !Object.hasOwn(protocols, raw.protocol)) {
      throw new Error("请选择模型类型和请求协议。");
    }
    const timeout = providerTimeouts().timeoutMs ?? 0;
    const signals = [signal, this.shutdown.signal];
    if (timeout) signals.push(AbortSignal.timeout(timeout));
    return discoverModels({ endpoint: endpointUrl(raw.endpoint), protocol: raw.protocol as ModelDraft["protocol"] },
      this.readCredentials(raw), AbortSignal.any(signals));
  }

  async removeProfile(model: Model) {
    const confirmed = await vscode.window.showWarningMessage(
      `Remove the model “${model.label}”?`, { modal: true }, "Remove",
    );
    if (!confirmed) return false;
    this.store.removeModel(model);
    this.changed();
    await this.deleteSecret(model.credentialId);
    return true;
  }

  private readJson(text: unknown, label: string) {
    if (typeof text !== "string" || !text.trim()) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (asObject(parsed) === parsed) return parsed;
    } catch {
      // JSON errors can include a fragment of a credential.
    }
    throw new Error(`${label}必须是有效的 JSON 对象。`);
  }

  private readCredentials(raw: Record<string, unknown>) {
    return credentials({
      apiKey: typeof raw.apiKey === "string" ? raw.apiKey.trim() || undefined : undefined,
      headersEnabled: raw.headersEnabled,
      headers: this.readJson(raw.headers, "自定义 Headers"),
    });
  }

  private readProfile(value: unknown) {
    const raw = asObject(value);
    const optionalNumber = (value: unknown) => value === undefined || value === "" ? undefined : Number(value);
    const model = modelDraft({
      label: raw.label, protocol: raw.protocol, endpoint: raw.endpoint, model: raw.model, notes: raw.notes || undefined,
      useFullUrl: raw.useFullUrl, reasoningEffort: raw.reasoningEffort || undefined,
      maxOutput: optionalNumber(raw.maxOutput), contextWindow: optionalNumber(raw.contextWindow),
      thinkingBudget: optionalNumber(raw.thinkingBudget),
      includeUsage: raw.includeUsage === "" ? undefined : raw.includeUsage === "true" ? true
        : raw.includeUsage === "false" ? false : raw.includeUsage,
      parametersEnabled: raw.parametersEnabled,
      parameters: this.readJson(raw.parameters, "额外参数"),
    });
    return { model, secret: this.readCredentials(raw) };
  }

  private async deleteSecret(id?: string) {
    if (!id) return;
    try {
      await this.secrets.delete(id);
    } catch {
      void vscode.window.showWarningMessage("Prophet updated the model but could not remove its old credentials from SecretStorage.");
    }
  }

  private async save(items: readonly ModelChange[]) {
    const models: Model[] = [];
    const created: string[] = [];
    try {
      for (const { model, secret, previous } of items) {
        let credentialId = secret === undefined ? previous?.credentialId : undefined;
        if (secret?.apiKey || Object.keys(secret?.headers ?? {}).length) {
          credentialId = `model/${randomUUID()}`;
          created.push(credentialId);
          await this.secrets.store(credentialId, JSON.stringify(secret));
        }
        models.push({ ...model, id: previous?.id ?? randomUUID(), credentialId });
      }
      this.store.saveModels(models, items.flatMap(item => item.previous ? [item.previous] : []));
    } catch (error) {
      await Promise.allSettled(created.map(id => this.secrets.delete(id)));
      throw error;
    }
    for (const item of items) {
      if (item.secret !== undefined) await this.deleteSecret(item.previous?.credentialId);
    }
    return models;
  }

  async importCursor() {
    const [file] = await vscode.window.showOpenDialog({
      title: "Open a local-cursor-server database backup",
      filters: { SQLite: ["db", "sqlite", "sqlite3"] },
    }) ?? [];
    if (!file) return;
    const { items, issues } = readCursorModels(file.fsPath);
    return this.importModels(items, issues);
  }

  async importProfiles() {
    const [file] = await vscode.window.showOpenDialog({ title: "Import Prophet profiles", filters: { JSON: ["json"] } }) ?? [];
    if (!file) return;
    return this.importModels(decodeProfiles(await vscode.workspace.fs.readFile(file)));
  }

  private async importModels(items: readonly ImportedModel[], issues?: ReadonlyMap<string, number>) {
    const { changes, duplicates } = await planModelImport(items, this.store.models(), async model => {
      if (!model.credentialId) return {};
      const stored = await this.secrets.get(model.credentialId);
      return stored ? credentials(JSON.parse(stored)) : undefined;
    });
    if (changes.length) {
      await this.save(changes);
      this.changed();
    }
    const updated = changes.filter(item => item.previous).length;
    const inserted = changes.length - updated;
    const summary = [`新增 ${inserted} 个模型，更新 ${updated} 个，${duplicates} 个无需变更。`];
    if (issues) {
      const sourceKeys = items.filter(item => item.secret?.apiKey).length;
      const writtenKeys = changes.filter(item => item.secret?.apiKey).length;
      summary.push(sourceKeys
        ? `源库有 ${sourceKeys} 个模型带 API Key，本次写入或更新 ${writtenKeys} 个。已匹配的相同密钥继续使用。`
        : "所选数据库中没有可用的 API Key。");
    }
    for (const [reason, count] of issues ?? []) {
      summary.push(`${count} × ${reason}`);
    }
    return { text: summary.join("\n"), warning: Boolean(issues?.size) };
  }

  async exportProfiles() {
    const models = this.list();
    const file = await vscode.window.showSaveDialog({
      title: "Export Prophet profiles", defaultUri: vscode.Uri.file(join(homedir(), "prophet-models.json")), filters: { JSON: ["json"] },
    });
    if (!file) return;
    await vscode.workspace.fs.writeFile(file, encodeProfiles(models));
    return "Exported model profiles.";
  }
}
