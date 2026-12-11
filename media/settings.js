"use strict";

const prophetWebview = acquireVsCodeApi();
const postProphetMessage = (type, data) => prophetWebview.postMessage({ type, ...data });
const prophetI18n = window.ProphetI18n ?? { language: "zh", setLanguage: () => "zh", apply() {}, t: key => key };
const prophetT = (key, params) => prophetI18n.t(key, params);
prophetI18n.setLanguage(document.documentElement.dataset.prophetLang);
prophetI18n.apply(document);
document.body.hidden = false;

(() => {
  const get = id => document.getElementById(id);
  const t = prophetT;
  const navigation = Array.from(document.querySelectorAll("[data-page]"));
  const fields = new Map(Array.from(document.querySelectorAll("[data-setting]"), field => [field.dataset.setting, field]));
  const detailTabs = Array.from(document.querySelectorAll("[data-detail]"));
  const kinds = ["chat", "title", "inline", "commit", "test"];
  const kind = new Proxy({}, { get: (_, key) => kinds.includes(key) ? t(`settings.calls.kind.${key}`) : undefined });
  const usage = new UsageView(get("page-usage"), kind);
  const status = new Proxy({}, { get: (_, key) => ["complete", "failed", "cancelled"].includes(key) ? t(`settings.calls.status.${key}`) : undefined });
  const count = value => value?.toLocaleString() ?? "—";
  const ms = value => value == null ? "—" : `${count(value)} ms`;
  const date = value => new Date(value).toLocaleString();
  const dirty = new Set();
  const pending = new Set();
  let page = "general";
  let turn;
  let pages = [undefined];
  let nextPage;
  let listRequest = 0;
  let detailRequest = 0;
  let record;
  let detailTab = "summary";
  let activeCall;
  let promptFolder;
  let skillsFolder;
  let skillsRequest = 0;
  let memoryFolder;
  let memoryRequest = 0;
  let subagentFolder;
  let subagentRequest = 0;
  let subagentWriteRequest = 0;
  let displayedSubagentFolder;
  const subagentRows = new Map();
  const subagentWrites = new Map();
  let lastSettings;
  let lastSkills;
  let lastCalls;
  let lastUsage;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  // The hidden source also serves as the control's accessible description.
  const tooltip = element("div", undefined, "settings-tooltip");
  tooltip.setAttribute("popover", "manual");
  tooltip.setAttribute("aria-hidden", "true");
  tooltip.tabIndex = -1;
  const tooltipTarget = "[data-tooltip], [aria-describedby]";
  let tooltipAnchor;
  let tooltipTimer;

  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipAnchor = undefined;
    if (tooltip.matches(":popover-open")) tooltip.hidePopover();
  }

  function queueTooltip(anchor, delay) {
    clearTimeout(tooltipTimer);
    if (anchor === tooltipAnchor && tooltip.matches(":popover-open")) return;
    hideTooltip();
    const hint = get(anchor.dataset.tooltip ?? anchor.getAttribute("aria-describedby"));
    if (!hint?.hidden || !hint.textContent.trim()) return;
    tooltipAnchor = anchor;
    tooltipTimer = setTimeout(() => {
      const rect = anchor.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= clientHeight || anchor.getAttribute("aria-expanded") === "true") {
        hideTooltip();
        return;
      }
      const host = anchor.closest("dialog[open]") ?? document.body;
      if (tooltip.parentElement !== host) host.append(tooltip);
      tooltip.textContent = hint.textContent.trim();
      tooltip.style.maxHeight = "";
      tooltip.showPopover();

      const gap = 4;
      const edge = 8;
      const above = rect.top - gap - edge;
      const below = clientHeight - rect.bottom - gap - edge;
      const placeBelow = tooltip.offsetHeight <= below || below >= above;
      tooltip.style.maxHeight = `${Math.max(24, placeBelow ? below : above)}px`;
      tooltip.style.left = `${Math.max(edge, Math.min(rect.left, clientWidth - tooltip.offsetWidth - edge))}px`;
      tooltip.style.top = `${placeBelow ? rect.bottom + gap : Math.max(edge, rect.top - gap - tooltip.offsetHeight)}px`;
    }, delay);
  }

  document.addEventListener("pointerover", event => {
    if (event.pointerType === "touch") return;
    if (tooltip.contains(event.target)) {
      clearTimeout(tooltipTimer);
      return;
    }
    const anchor = event.target.closest(tooltipTarget);
    if (anchor && !anchor.contains(event.relatedTarget)) queueTooltip(anchor, 350);
  });
  document.addEventListener("pointerout", event => {
    if (!tooltipAnchor || (!tooltipAnchor.contains(event.target) && !tooltip.contains(event.target))) return;
    if (tooltipAnchor.contains(event.relatedTarget) || tooltip.contains(event.relatedTarget) || tooltipAnchor.matches(":focus-visible")) return;
    clearTimeout(tooltipTimer);
    tooltipTimer = setTimeout(hideTooltip, 150);
  });
  document.addEventListener("focusin", event => {
    if (!event.target.matches(":focus-visible")) return;
    const anchor = event.target.closest(tooltipTarget);
    if (anchor) queueTooltip(anchor, 0);
    else hideTooltip();
  });
  document.addEventListener("focusout", event => {
    if (event.target === tooltipAnchor && !tooltipAnchor.matches(":hover") && !tooltip.matches(":hover")) hideTooltip();
  });
  document.addEventListener("pointerdown", event => {
    if (!tooltip.contains(event.target)) hideTooltip();
  });
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    if (tooltip.matches(":popover-open")) {
      event.preventDefault();
      event.stopPropagation();
    }
    hideTooltip();
  }, true);
  window.addEventListener("scroll", event => {
    if (event.target === tooltip) return;
    const focused = tooltipAnchor?.matches(":focus-visible") && tooltipAnchor;
    hideTooltip();
    if (focused) queueTooltip(focused, 120);
  }, true);
  window.addEventListener("resize", hideTooltip);
  window.addEventListener("blur", hideTooltip);
  document.addEventListener("close", hideTooltip, true);

  function notice(text, error = false) {
    const output = get("settings-status");
    output.hidden = !text;
    output.textContent = text;
    output.classList.toggle("settings-error", error);
  }

  const mcpEndpoint = get("mcp-endpoint");
  const mcpHttp = get("mcp-http");
  const mcpStdio = get("mcp-stdio");
  const mcpCommand = get("mcp-command");
  const mcpArgs = get("mcp-args");
  const mcpEnv = get("mcp-env");
  const mcpDiscover = get("mcp-discover");
  const mcpTools = get("mcp-tools");
  let mcpRequest = 0;
  let mcpAction;
  const mcpName = get("mcp-name");
  const mcpSelector = get("mcp-folder");
  const mcpSave = get("mcp-form").querySelector('[type="submit"]');
  let mcpFolder;
  let mcpServers;
  const mcpTimeout = get("mcp-timeout");
  const mcpCancel = get("mcp-cancel");
  let originalName;
  let mcpFields;
  let draftTools;

  function clearMcpEditor() {
    originalName = undefined;
    mcpName.value = mcpEndpoint.value = "";
    mcpHttp.checked = true;
    mcpCommand.value = mcpArgs.value = mcpEnv.value = "";
    mcpTimeout.value = "30000";
    draftTools = undefined;
    mcpTools.replaceChildren();
  }
  let mcpMessage;

  function mcpStatus(key, params, error) {
    mcpMessage = [key, params, error];
    const output = get("mcp-status");
    output.textContent = error ?? (key ? t(key, params) : "");
    output.classList.toggle("settings-error", Boolean(error));
  }

  function editorConnection() {
    if (mcpHttp.checked) {
      const endpoint = mcpEndpoint.value.trim();
      try {
        const url = new URL(endpoint);
        const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        if (!url.username && !url.password && !url.search && !url.hash &&
            (url.protocol === "https:" || (local && url.protocol === "http:"))) return { transport: "http", endpoint };
      } catch { /* Incomplete URL. */ }
      return { error: endpoint ? "mcp.invalid" : "" };
    }
    const command = mcpCommand.value.trim();
    let args, env;
    try { args = JSON.parse(mcpArgs.value.trim() || "[]"); } catch { /* Report below. */ }
    try { env = JSON.parse(mcpEnv.value.trim() || "{}"); } catch { /* Report below. */ }
    const string = value => typeof value === "string" && !value.includes("\0");
    if (!Array.isArray(args) || !args.every(string)) return { error: "settings.mcp.badArgs" };
    if (!env || typeof env !== "object" || Array.isArray(env) ||
        !Object.entries(env).every(([key, value]) => key && !key.includes("=") && string(key) && string(value))) return { error: "settings.mcp.badEnv" };
    if (!command || !string(command)) return { error: command ? "settings.mcp.badCommand" : "" };
    return { transport: "stdio", command, args, env };
  }

  function mcpControls() {
    const available = Boolean(lastSettings?.trusted && mcpSelector.value);
    // Opening the file only replies on error, so it must not lock the page.
    const busy = Boolean(mcpAction && mcpAction !== "open");
    const editable = available && !busy && Boolean(mcpServers);
    get("mcp-refresh").disabled = get("mcp-open").disabled = !available || busy;
    const local = mcpStdio.checked;
    get("mcp-http-fields").hidden = local;
    get("mcp-stdio-fields").hidden = !local;
    mcpEndpoint.required = !local;
    mcpCommand.required = local;
    mcpEndpoint.disabled = !editable || local;
    mcpCommand.disabled = mcpArgs.disabled = mcpEnv.disabled = !editable || !local;
    mcpHttp.disabled = mcpStdio.disabled = mcpName.disabled = mcpTimeout.disabled = mcpCancel.disabled = !editable;
    mcpCancel.hidden = originalName === undefined;
    get("mcp-editor-title").textContent = originalName === undefined ? t("settings.mcp.add") : t("settings.mcp.editing", { name: originalName });
    const connection = editorConnection();
    get("mcp-validation").textContent = connection.error ? t(connection.error) : "";
    mcpDiscover.disabled = !editable || !connection.transport || !mcpTimeout.validity.valid;
    mcpSave.disabled = mcpDiscover.disabled || !mcpName.value.trim();
    for (const button of get("mcp-list").querySelectorAll("button")) button.disabled = !editable;
  }

  function renderTools(list, tools) {
    list.replaceChildren();
    for (const tool of tools ?? []) {
      if (typeof tool?.name !== "string") continue;
      const row = element("li", undefined, "setting-row setting-block");
      row.append(element("strong", tool.name));
      if (typeof tool.description === "string") row.append(element("small", tool.description));
      if (tool.inputSchema != null) {
        const details = element("details");
        details.append(element("summary", t("settings.mcp.schema")), element("pre", JSON.stringify(tool.inputSchema, null, 2)));
        row.append(details);
      }
      list.append(row);
    }
  }

  function savedConnection(server) {
    return server.transport === "stdio"
      ? { transport: "stdio", command: server.command, args: server.args ?? [], env: Object.fromEntries(Object.entries(server.env ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) }
      : { transport: "http", endpoint: server.endpoint };
  }

  function renderMcpServers() {
    const list = get("mcp-list");
    list.replaceChildren();
    list.hidden = !mcpServers?.length;
    get("mcp-empty").hidden = mcpServers?.length !== 0;
    renderTools(mcpTools, draftTools);
    for (const server of mcpServers ?? []) {
      const { name, timeoutMs = 30000, tools, discoveredAt } = server;
      const connection = savedConnection(server);
      const local = connection.transport === "stdio";
      const row = element("li", undefined, "setting-row");
      const summary = element("div");
      const description = local ? `${t("settings.mcp.local")} · ${connection.command}` : `Streamable HTTP · ${connection.endpoint}`;
      summary.append(element("strong", name), element("small", description), element("small", `${t("settings.mcp.timeout")}: ${timeoutMs}`));
      const actions = element("div", undefined, "setting-actions");
      const edit = element("button", t("settings.mcp.edit"));
      edit.addEventListener("click", () => {
        clearMcpEditor();
        originalName = name;
        mcpTimeout.value = String(timeoutMs);
        mcpName.value = name;
        if (local) {
          mcpStdio.checked = true;
          mcpCommand.value = connection.command;
          mcpArgs.value = JSON.stringify(connection.args);
          mcpEnv.value = JSON.stringify(connection.env, null, 2);
        } else mcpEndpoint.value = connection.endpoint;
        mcpStatus();
        mcpControls();
        (local ? mcpCommand : mcpEndpoint).focus();
      });
      const remove = element("button", t("settings.mcp.delete"));
      remove.addEventListener("click", () => sendMcp("delete", { name, ...connection, timeoutMs }));
      const cached = Array.isArray(tools);
      const discover = element("button", t(cached ? "settings.mcp.refreshTools" : "settings.mcp.discover"));
      discover.addEventListener("click", () => sendMcp("discover", { name, ...connection, timeoutMs }, true));
      actions.append(discover, edit, remove);
      row.append(summary, actions);
      const catalog = element("div", undefined, "mcp-catalog");
      const date = new Date(discoveredAt ?? NaN);
      catalog.append(element("small", cached ? t("settings.mcp.snapshot", {
        date: Number.isFinite(date.getTime()) ? date.toLocaleString(prophetI18n.language) : "—"
      }) : t("settings.mcp.noCache")));
      if (cached && !tools.length) catalog.append(element("small", t("mcp.empty")));
      if (cached && tools.length) {
        const inventory = element("ul");
        renderTools(inventory, tools);
        catalog.append(inventory);
      }
      row.append(catalog);
      list.append(row);
    }
    mcpControls();
  }

  function loadMcp() {
    mcpAction = mcpServers = undefined;
    clearMcpEditor();
    get("mcp-path").textContent = "";
    renderMcpServers();
    if (!mcpSelector.value || !lastSettings?.trusted) {
      mcpStatus(!mcpSelector.value ? "settings.skills.noFolder" : "settings.mcp.untrusted");
      return;
    }
    sendMcp("load");
  }

  function sendMcp(action, fields = {}, fromList = false) {
    const folder = mcpSelector.value;
    if (!folder || !lastSettings?.trusted) return;
    mcpAction = action;
    mcpFields = { ...fields, fromList };
    const statusKey = { load: "settings.mcp.loading", save: "settings.mcp.saving", discover: "settings.mcp.discovering" }[action];
    mcpStatus(statusKey);
    mcpControls();
    postProphetMessage(`settings-mcp-${action}`, { folder, request: ++mcpRequest, ...fields });
  }

  function mcpResult(data) {
    if (page !== "mcp" || data.folder !== mcpSelector.value || !lastSettings?.trusted ||
      data.type !== `settings-mcp-${mcpAction}` || data.request !== mcpRequest) return;
    const action = mcpAction;
    mcpAction = undefined;
    if (["load", "save", "delete"].includes(action)) {
      get("mcp-path").textContent = data.path;
      if (!data.error) {
        mcpServers = data.servers;
        if (action === "save" || (action === "delete" && originalName === mcpFields.name)) clearMcpEditor();
      }
      renderMcpServers();
    } else mcpControls();
    if (data.error) return mcpStatus(undefined, undefined, data.error);
    if (action !== "discover") {
      mcpStatus(action === "save" ? "settings.mcp.saved" : action === "delete" ? "settings.mcp.deleted" : undefined,
        { name: mcpFields.name });
      return;
    }
    const tools = Array.isArray(data.tools) ? data.tools : [];
    const server = mcpServers.find(item => item.name === mcpFields.name &&
      JSON.stringify(savedConnection(item)) === JSON.stringify(savedConnection(mcpFields)) &&
      (item.timeoutMs ?? 30000) === mcpFields.timeoutMs);
    if (server) Object.assign(server, { tools, discoveredAt: data.discoveredAt });
    if (!mcpFields.fromList) draftTools = tools;
    renderMcpServers();
    const count = tools.length;
    mcpStatus(count ? "settings.mcp.found" : "mcp.empty", { count });
  }

  for (const input of [mcpName, mcpHttp, mcpStdio, mcpEndpoint, mcpCommand, mcpArgs, mcpEnv, mcpTimeout]) input.addEventListener("input", () => {
    draftTools = undefined;
    mcpTools.replaceChildren();
    mcpStatus();
    mcpControls();
  });
  mcpCancel.addEventListener("click", () => {
    clearMcpEditor();
    mcpStatus();
    mcpControls();
    mcpName.focus();
  });
  const editorFields = () => ({ name: mcpName.value.trim(), ...editorConnection(), timeoutMs: mcpTimeout.valueAsNumber });
  get("mcp-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!mcpSave.disabled) sendMcp("save", { ...editorFields(), ...(originalName === undefined ? {} : { originalName }) });
  });
  mcpDiscover.addEventListener("click", () => sendMcp("discover", editorFields()));
  get("mcp-refresh").addEventListener("click", loadMcp);
  get("mcp-open").addEventListener("click", () => sendMcp("open"));
  mcpSelector.addEventListener("change", () => { mcpFolder = mcpSelector.value; loadMcp(); });

  function open(pageName, turnId) {
    if (!navigation.some(button => button.dataset.page === pageName)) return;
    hideTooltip();
    if (pageName !== "usage") usage.closePicker();
    page = pageName;
    for (const button of navigation) {
      const name = button.dataset.page;
      const selected = name === page;
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
      get(`page-${name}`).hidden = !selected;
    }
    notice("");
    window.scrollTo(0, 0);
    if (page === "mcp") loadMcp();
    if (page === "models") postProphetMessage("models-ready");
    if (page === "usage") postProphetMessage("settings-usage");
    if (page === "skills") loadSkills();
    if (page === "memory") loadMemory();
    if (page === "agent" && lastSettings) loadSubagents();
    if (page === "calls") {
      turn = turnId;
      get("call-filter").hidden = !turn;
      loadCalls(true);
    }
  }

  function save(field) {
    const key = field.dataset.setting;
    pending.add(key);
    field.disabled = true;
    const submit = field.form?.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    const value = field.type === "checkbox" ? field.checked : field.type === "number" ? field.valueAsNumber : field.value;
    postProphetMessage("settings-write", { key, value });
  }

  function state(data) {
    const previousMcpFolder = mcpSelector.value;
    const previousMemoryFolder = get("memory-folder").value;
    const previousTrust = lastSettings?.trusted;
    lastSettings = data;
    for (const [key, field] of fields) {
      if (dirty.has(key) || pending.has(key)) continue;
      if (field.type === "checkbox") field.checked = data.values[key];
      else field.value = data.values[key];
    }
    get("data-file").textContent = data.dataFile;
    for (const [id, previous] of [["prompt-folder", promptFolder], ["skills-folder", skillsFolder],
      ["subagent-folder", subagentFolder], ["memory-folder", memoryFolder], ["mcp-folder", mcpFolder]]) {
      const selector = get(id);
      const selected = previous ?? data.folder;
      selector.replaceChildren(...data.folders.map(folder => new Option(folder.name, folder.id)));
      if (data.folders.some(folder => folder.id === selected)) selector.value = selected;
      selector.hidden = data.folders.length < 2;
    }
    if (page === "mcp" && (previousMcpFolder !== mcpSelector.value || previousTrust !== data.trusted)) loadMcp();
    get("refresh-prompts").disabled = !data.trusted || !get("prompt-folder").value;
    if (page === "skills") loadSkills();
    if (page === "memory" && (previousMemoryFolder !== get("memory-folder").value || previousTrust !== data.trusted)) loadMemory();
    if (page === "agent") loadSubagents();
  }

  function loadSubagents() {
    const folder = get("subagent-folder").value;
    const available = Boolean(folder && lastSettings?.trusted);
    get("subagent-rescan").disabled = !available;
    if (!available || folder !== displayedSubagentFolder) {
      displayedSubagentFolder = undefined;
      get("subagent-models").hidden = get("subagent-issues").hidden = true;
      get("subagent-status").textContent = !folder ? t("settings.subagents.noFolder")
        : !available ? t("settings.subagents.untrusted") : t("settings.subagents.scanning");
    }
    const request = ++subagentRequest;
    if (available) postProphetMessage("settings-subagents", { request, folder });
  }

  function subagentValue(preference) {
    return preference === undefined ? "profile" : preference === null ? "follow" : `model:${preference}`;
  }

  function showSubagents(data) {
    displayedSubagentFolder = data.folder;
    get("subagent-rescan").disabled = !data.folder || !data.trusted;
    get("subagent-status").textContent = !data.folder ? t("settings.subagents.noFolder")
      : !data.trusted ? t("settings.subagents.untrusted") : data.agents.length ? "" : t("settings.subagents.none");
    for (const row of subagentRows.values()) row.dispose?.();
    subagentRows.clear();
    const list = get("subagent-models");
    const temporary = { name: t("settings.subagents.temporary"), description: t("settings.subagents.temporary.hint"),
      preference: data.temporaryPreference, temporary: true };
    list.hidden = !data.folder || !data.trusted;
    const agents = list.hidden ? [] : [temporary, ...data.agents];
    list.replaceChildren(...agents.map(agent => {
      const key = JSON.stringify([data.folder, agent.temporary ? null : agent.name]);
      const row = element("div", undefined, "setting-row subagent-row");
      const summary = element("div", undefined, "subagent-summary");
      summary.append(element("strong", agent.name), element("small", agent.description));
      const choice = element("div", undefined, "subagent-choice");
      const select = element("select");
      select.setAttribute("aria-label", t("settings.subagents.modelFor", { name: agent.name }));
      const profile = agent.model ? t("settings.subagents.useProfile", { model: agent.model }) : t("settings.subagents.defaultModel");
      if (!agent.temporary) select.add(new Option(profile, "profile"));
      select.add(new Option(t("settings.subagents.follow"), "follow"));
      for (const model of data.models) select.add(new Option(model.label, subagentValue(model.id)));
      const savedValue = subagentValue(agent.temporary ? agent.preference ?? null : agent.preference);
      if (typeof agent.preference === "string" && !data.models.some(model => model.id === agent.preference)) {
        const missing = new Option(t("settings.subagents.missingModel", { model: agent.preference }), savedValue);
        missing.disabled = true;
        select.add(missing);
      }
      const writing = subagentWrites.get(key);
      select.value = writing?.value ?? savedValue;
      select.disabled = Boolean(writing);
      const feedback = element("small");
      feedback.setAttribute("role", "status");
      feedback.hidden = true;
      choice.append(select, feedback);
      row.append(summary, choice);
      const control = { select, feedback, savedValue, dispose: window.ProphetDropdown.upgrade(select) };
      subagentRows.set(key, control);
      select.addEventListener("change", () => {
        const value = select.value;
        const preference = value === "follow" ? null : value === "profile" ? undefined : value.slice("model:".length);
        const request = ++subagentWriteRequest;
        subagentWrites.set(key, { request, value });
        feedback.hidden = true;
        select.disabled = true;
        postProphetMessage("settings-subagent-write", { folder: data.folder, request, preference,
          ...(agent.temporary ? { temporary: true } : { name: agent.name }) });
      });
      return row;
    }));
    get("subagent-issues").hidden = !data.issues.length;
    get("subagent-issue-list").replaceChildren(...data.issues.map(issue => element("li", issue)));
  }

  function subagentResult(data) {
    for (const [key, writing] of subagentWrites) {
      if (data.request !== writing.request) continue;
      subagentWrites.delete(key);
      const control = subagentRows.get(key);
      if (!control) return;
      const { select, feedback } = control;
      if (data.error) select.value = control.savedValue;
      else control.savedValue = writing.value;
      select.disabled = false;
      feedback.hidden = false;
      feedback.classList.toggle("settings-error", Boolean(data.error));
      feedback.textContent = data.error ?? t("settings.saved");
      if (page === "agent" && document.activeElement === document.body) {
        queueMicrotask(() => {
          if (document.activeElement === document.body) select.previousElementSibling?.focus({ preventScroll: true });
        });
      }
      return;
    }
  }

  function loadSkills() {
    hideTooltip();
    get("skills-refresh").disabled = true;
    get("skills-path").hidden = true;
    get("skills-status").textContent = t("settings.skills.scanning");
    get("skills-list").hidden = get("skills-issues").hidden = true;
    postProphetMessage("settings-skills", { request: ++skillsRequest, folder: get("skills-folder").value });
  }

  function showSkills(data) {
    lastSkills = data;
    const { folderPath, trusted, skills, issues } = data;
    const workspace = get("skills-path");
    workspace.hidden = !folderPath;
    workspace.textContent = folderPath ?? "";
    get("skills-refresh").disabled = !folderPath || !trusted;
    get("skills-status").textContent = !folderPath ? t("settings.skills.noFolder")
      : !trusted ? t("settings.skills.untrusted")
      : skills.length ? "" : t("settings.skills.none");
    const list = get("skills-list");
    list.hidden = !skills.length;
    const folder = get("skills-folder").value;
    list.replaceChildren(...skills.map((skill, index) => {
      const row = element("div", undefined, "setting-row");
      const summary = element("div");
      const name = element("strong", skill.name);
      const description = element("span", skill.description);
      description.id = `skill-description-${index}`;
      description.hidden = true;
      name.dataset.tooltip = description.id;
      summary.append(name, description, element("small", skill.path));
      const button = element("button", t("settings.skills.open"));
      button.type = "button";
      button.setAttribute("aria-label", t("settings.skills.open.aria", { name: skill.name }));
      button.setAttribute("aria-describedby", description.id);
      button.addEventListener("click", () => postProphetMessage("settings-open-skill", { folder, path: skill.path }));
      row.append(summary, button);
      return row;
    }));
    get("skills-issues").hidden = !issues.length;
    get("skills-issue-list").replaceChildren(...issues.map(issue => {
      const row = element("div", undefined, "setting-row");
      const summary = element("div");
      summary.append(element("strong", issue.path), element("small", issue.message));
      row.append(summary);
      return row;
    }));
  }

  function loadMemory() {
    const request = ++memoryRequest;
    const folder = get("memory-folder").value;
    const trusted = lastSettings?.trusted;
    get("memory-refresh").disabled = !folder || !trusted;
    get("memory-list").replaceChildren();
    get("memory-status").textContent = t(!lastSettings ? "settings.memory.loading" : !folder ? "settings.skills.noFolder"
      : !trusted ? "settings.memory.untrusted" : "settings.memory.loading");
    if (folder && trusted) postProphetMessage("settings-memory", { request, folder });
  }

  function showMemory(data) {
    const { available, trusted, groups, incomplete, request } = data;
    const folder = get("memory-folder").value;
    get("memory-refresh").disabled = !available || !trusted;
    get("memory-status").textContent = !available ? t("settings.skills.noFolder") : !trusted ? t("settings.memory.untrusted")
      : incomplete ? t("settings.memory.incomplete") : groups.length ? "" : t("settings.memory.none");
    get("memory-list").replaceChildren(...groups.map(({ region, paths }) => {
      const group = element("section", undefined, "settings-group");
      const title = element("h2", t(`settings.memory.${region}`));
      title.id = `memory-region-${region}`;
      group.setAttribute("aria-labelledby", title.id);
      const card = element("div", undefined, "settings-card");
      for (const path of paths) {
        const row = element("div", undefined, "setting-row");
        const button = element("button", t("settings.memory.open"));
        button.type = "button";
        button.setAttribute("aria-label", t("settings.memory.open.aria", { path }));
        button.addEventListener("click", () => {
          notice("");
          postProphetMessage("settings-open-memory", { folder, path, request });
        });
        row.append(element("strong", path.split("/").slice(3).join("/")), button);
        card.append(row);
      }
      group.append(title, card);
      return group;
    }));
  }

  function loadCalls(reset = false) {
    if (reset) pages = [undefined];
    get("calls-previous").disabled = get("calls-next").disabled = true;
    get("calls-table").hidden = get("calls-empty").hidden = true;
    get("call-detail").hidden = true;
    get("call-detail-data").replaceChildren();
    activeCall = record = undefined;
    detailRequest++;
    postProphetMessage("settings-calls", { request: ++listRequest, turn, before: pages.at(-1) });
  }

  function loadDetail(id, focus) {
    activeCall = id;
    for (const button of get("calls-rows").querySelectorAll("button")) {
      if (button.dataset.call === id) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
    get("call-detail").hidden = true;
    get("call-detail-data").replaceChildren();
    detailTab = "summary";
    postProphetMessage("settings-call", { request: ++detailRequest, id });
    if (focus) get("call-detail").dataset.focus = "true";
    else delete get("call-detail").dataset.focus;
  }

  function callRows(data) {
    lastCalls = data;
    nextPage = data.next;
    get("calls-table").hidden = !data.calls.length;
    get("calls-empty").hidden = Boolean(data.calls.length);
    get("calls-pagination").hidden = !nextPage && pages.length === 1;
    get("calls-previous").disabled = pages.length === 1;
    get("calls-next").disabled = !nextPage;
    const rows = data.calls.map(call => {
      const row = element("tr");
      const cell = element("td");
      const button = element("button", call.modelLabel, "call-link");
      button.type = "button";
      button.dataset.call = call.id;
      button.title = call.model;
      cell.append(button, element("small", call.model));
      const state = element("td");
      state.append(element("span", status[call.status] ?? call.status, `call-status is-${call.status}`));
      row.append(cell, element("td", kind[call.kind] ?? call.kind), state, element("td", date(call.createdAt)),
        element("td", ms(call.duration)), element("td", count(call.usage.output)));
      row.addEventListener("click", () => loadDetail(call.id, true));
      return row;
    });
    get("calls-rows").replaceChildren(...rows);
    if (turn && data.calls.length === 1 && pages.length === 1 && !nextPage) loadDetail(data.calls[0].id, false);
  }

  function fieldsFor(call) {
    const { usage } = call;
    const total = call.total ?? (usage.input != null && usage.output != null ? usage.input + usage.output : undefined);
    return [
      [t("settings.calls.field.id"), call.id], [t("settings.calls.field.kind"), kind[call.kind]],
      [t(call.kind === "chat" ? "settings.calls.field.conversation" : "settings.calls.field.session"), call.session],
      [t("settings.calls.field.turn"), call.turn], [t("settings.calls.field.round"), call.round],
      [t("settings.calls.field.model"), call.model], [t("settings.calls.field.protocol"), call.protocol],
      [t("settings.calls.field.endpoint"), call.endpoint], [t("settings.calls.field.url"), call.url],
      [t("settings.calls.field.effort"), call.reasoningEffort],
      [t("settings.calls.field.thinkingBudget"), count(call.thinkingBudget)],
      [t("settings.calls.field.status"), status[call.status]], [t("settings.calls.field.httpStatus"), call.httpStatus],
      [t("settings.calls.field.finishReason"), call.finishReason], [t("settings.calls.field.createdAt"), date(call.createdAt)],
      [t("settings.calls.field.duration"), ms(call.duration)], [t("settings.calls.field.ttfb"), ms(call.ttfb)],
      [t("settings.calls.field.ttfr"), ms(call.ttfr)], [t("settings.calls.field.ttft"), ms(call.ttft)],
      [t("settings.calls.field.input"), count(usage.input)], [t("settings.calls.field.output"), count(usage.output)],
      [t("settings.calls.field.total"), count(total)],
      [t("settings.calls.field.cached"), count(usage.cached)], [t("settings.calls.field.cacheWrite"), count(usage.cacheWrite)],
      [t("settings.calls.field.reasoning"), count(call.reasoning)],
      [t("settings.calls.field.messages"), call.messages], [t("settings.calls.field.tools"), call.tools],
      [t("settings.calls.field.format"), call.format],
      [t("settings.calls.field.requestBytes"), count(call.requestBytes)],
      [t("settings.calls.field.responseBytes"), count(call.responseBytes)],
      [t("settings.calls.field.responseChunks"), count(call.responseChunks)],
      [t("settings.calls.field.detailed"), call.detailed ? t("settings.calls.detailed.on") : t("settings.calls.detailed.off")],
      [t("settings.calls.field.errorKind"), call.errorKind], [t("settings.calls.field.error"), call.error],
    ];
  }

  function payload(value) {
    const node = element("pre");
    node.tabIndex = 0;
    node.append(element("code", value));
    return node;
  }

  function prettify(text) {
    try { return JSON.stringify(JSON.parse(text), null, 2); }
    catch { return text; }
  }

  function renderDetail(tab) {
    if (!record) return;
    detailTab = tab;
    const target = get("call-detail-data");
    for (const button of detailTabs) {
      const selected = button.dataset.detail === tab;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      if (selected) target.setAttribute("aria-labelledby", button.id);
    }
    const { call, payload: data } = record;
    if (tab === "summary") {
      const grid = element("dl", undefined, "call-metrics");
      for (const [label, value] of fieldsFor(call)) {
        const cell = element("div");
        cell.append(element("dt", label), element("dd", value ?? "—"));
        grid.append(cell);
      }
      target.replaceChildren(grid);
    } else if (tab === "request" && data?.headers && data.request !== undefined) {
      const bytes = t("settings.calls.bytes", { bytes: count(call.requestBytes) });
      target.replaceChildren(
        element("p", data.requestTruncated ? `${bytes} · ${t("settings.calls.captureLimit")}` : bytes),
        element("h3", t("settings.calls.headers")), payload(JSON.stringify(data.headers, null, 2)),
        element("h3", t("settings.calls.body")), payload(data.requestTruncated ? data.request : prettify(data.request)),
      );
    } else if (tab === "response" && data?.response !== undefined) {
      const text = call.format === "JSON" && !data.responseTruncated ? prettify(data.response) : data.response;
      const summary = t("settings.calls.chunks", { chunks: count(call.responseChunks), bytes: count(call.responseBytes) });
      target.replaceChildren(element("p", data.responseTruncated ? `${summary} · ${t("settings.calls.partial")}` : summary),
        payload(text));
    } else {
      target.replaceChildren(element("p", call.detailed ? t("settings.calls.noContent") : t("settings.calls.needDetailed")));
    }
  }

  function showDetail(result) {
    if (!result || result.call.id !== activeCall) {
      notice(t("settings.calls.unavailable"), true);
      return;
    }
    record = result;
    const detail = get("call-detail");
    get("call-detail-title").textContent = result.call.modelLabel;
    get("call-detail-caption").textContent = t("settings.calls.caption",
      { kind: kind[result.call.kind] ?? result.call.kind, round: result.call.round });
    get("calls-table").hidden = get("calls-pagination").hidden = true;
    detail.hidden = false;
    renderDetail(detailTab);
    if (detail.dataset.focus) {
      delete detail.dataset.focus;
      get("call-detail-title").focus();
    }
  }

  function relabel() {
    hideTooltip();
    prophetI18n.apply(document);
    if (lastSettings) state(lastSettings);
    if (page === "mcp") renderMcpServers();
    if (mcpMessage) mcpStatus(...mcpMessage);
    if (lastSkills && page === "skills") showSkills(lastSkills);
    if (page === "memory") loadMemory();
    if (lastCalls && page === "calls") callRows(lastCalls);
    if (record) showDetail(record);
    if (lastUsage) usage.update(lastUsage);
    window.dispatchEvent(new CustomEvent("prophet:language"));
  }

  window.addEventListener("message", ({ data }) => {
    switch (data.type) {
      case "settings-view": open(data.page, data.turn); break;
      case "settings-mcp-load":
      case "settings-mcp-open":
      case "settings-mcp-delete":
      case "settings-mcp-save":
      case "settings-mcp-discover": mcpResult(data); break;
      case "settings-state": state(data); break;
      case "settings-language":
        prophetI18n.setLanguage(data.language);
        document.documentElement.dataset.prophetLang = prophetI18n.language;
        document.documentElement.lang = prophetI18n.language === "en" ? "en" : "zh-CN";
        relabel();
        break;
      case "settings-result": {
        const field = fields.get(data.key);
        if (!field) break;
        pending.delete(data.key);
        if (!data.error) dirty.delete(data.key);
        field.disabled = false;
        const submit = field.form?.querySelector('[type="submit"]');
        if (submit) submit.disabled = false;
        notice(data.error ?? t("settings.saved"), Boolean(data.error));
        break;
      }
      case "settings-skills": if (data.request === skillsRequest) showSkills(data); break;
      case "settings-memory": if (data.request === memoryRequest && page === "memory") showMemory(data); break;
      case "settings-memory-unavailable":
        if (page === "memory" && data.request === memoryRequest && data.folder === get("memory-folder").value) {
          notice(t("settings.memory.unavailable"), true);
          loadMemory();
        }
        break;
      case "settings-subagents": if (data.request === subagentRequest && page === "agent") showSubagents(data); break;
      case "settings-subagent-result": subagentResult(data); break;
      case "settings-calls": if (data.request === listRequest) callRows(data); break;
      case "settings-call": if (data.request === detailRequest && page === "calls") showDetail(data.record); break;
      case "settings-usage": lastUsage = data.rows; usage.update(data.rows); break;
    }
  });

  for (const button of navigation) button.addEventListener("click", () => open(button.dataset.page));
  for (const field of fields.values()) {
    if (field.type === "checkbox" || field.tagName === "SELECT") field.addEventListener("change", () => save(field));
    else {
      field.addEventListener("input", () => dirty.add(field.dataset.setting));
      field.form.addEventListener("submit", event => {
        event.preventDefault();
        if (!field.disabled) save(field);
      });
    }
  }
  get("prompt-folder").addEventListener("change", event => { promptFolder = event.currentTarget.value; });
  get("skills-folder").addEventListener("change", event => { skillsFolder = event.currentTarget.value; loadSkills(); });
  get("skills-refresh").addEventListener("click", loadSkills);
  get("memory-folder").addEventListener("change", event => {
    memoryFolder = event.currentTarget.value;
    notice("");
    loadMemory();
  });
  get("memory-refresh").addEventListener("click", () => { notice(""); loadMemory(); });
  get("subagent-folder").addEventListener("change", event => { subagentFolder = event.currentTarget.value; loadSubagents(); });
  get("subagent-rescan").addEventListener("click", loadSubagents);
  for (const button of document.querySelectorAll("[data-command]")) {
    button.addEventListener("click", () => postProphetMessage("settings-command",
      { action: button.dataset.command, folder: get("prompt-folder").value }));
  }
  for (const [index, button] of detailTabs.entries()) {
    button.addEventListener("click", () => renderDetail(button.dataset.detail));
    const shortcuts = new Map([["ArrowLeft", detailTabs.at(index - 1)], ["ArrowRight", detailTabs[(index + 1) % detailTabs.length]],
      ["Home", detailTabs[0]], ["End", detailTabs.at(-1)]]);
    button.addEventListener("keydown", event => {
      const next = shortcuts.get(event.key);
      if (!next) return;
      event.preventDefault();
      renderDetail(next.dataset.detail);
      next.focus();
    });
  }
  get("calls-refresh").addEventListener("click", () => loadCalls(true));
  get("calls-back").addEventListener("click", () => {
    get("call-detail").hidden = true;
    get("call-detail-data").replaceChildren();
    get("calls-table").hidden = false;
    get("calls-pagination").hidden = !nextPage && pages.length === 1;
    get("calls-rows").querySelector('[aria-current="true"]')?.focus();
    record = undefined;
  });
  get("calls-all").addEventListener("click", () => open("calls"));
  get("calls-previous").addEventListener("click", () => { pages.pop(); loadCalls(); });
  get("calls-next").addEventListener("click", () => { pages.push(nextPage); loadCalls(); });
  get("usage-refresh").addEventListener("click", () => postProphetMessage("settings-usage"));
  window.addEventListener("DOMContentLoaded", () => postProphetMessage("settings-ready"), { once: true });
})();
