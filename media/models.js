(() => {
  "use strict";
  const prophetI18n = window.ProphetI18n ?? { language: "zh", setLanguage: () => "zh", apply() {}, t: key => key };
  const t = (key, params) => prophetI18n.t(key, params);
  const get = id => document.getElementById(id);
  const form = get("model-form");
  const editor = get("model-dialog");
  const discard = get("discard-dialog");
  const status = get("status");
  const testDetails = get("test-details");
  const provider = get("provider");
  const protocol = get("protocol");
  const endpoint = get("endpoint");
  const useFullUrl = get("useFullUrl");
  const apiKey = get("apiKey");
  const headersEnabled = get("headersEnabled");
  const parametersEnabled = get("parametersEnabled");
  const formFields = ["label", "endpoint", "model", "notes", "apiKey", "headers", "maxOutput", "contextWindow",
    "reasoningEffort", "thinkingBudget", "includeUsage", "parameters"];
  const tools = ["import", "importCursor", "export"];
  const send = postProphetMessage;
  const dropdown = window.ProphetDropdown ?? { combobox: () => ({ set() {}, clear() {} }), close: () => false };
  const suggestions = dropdown.combobox(get("model"));
  const readForm = () => ({
    ...Object.fromEntries(formFields.map(id => [id, get(id).value])),
    protocol: provider.value === "anthropic" ? "anthropic" : protocol.value,
    useFullUrl: useFullUrl.checked,
    headersEnabled: headersEnabled.checked,
    parametersEnabled: parametersEnabled.checked,
  });

  let state;
  let current;
  let initial;
  let credentialsLoading = false;
  let pending;
  let requestId = 0;
  let addRequested = false;
  let testResult;
  let grouping = "flat";
  const collapsed = new Set();

  function dirty() {
    return initial !== JSON.stringify(readForm());
  }

  function setStatus(text = "", tone = "") {
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function setPageNotice(text = "", error = false) {
    const output = get("models-notice");
    output.hidden = !text;
    output.textContent = text;
    output.classList.toggle("settings-error", error);
  }

  function showTestResult(result) {
    testResult = result;
    testDetails.hidden = !result;
    testDetails.open = false;
    get("test-detail-label").textContent = t("models.test.details");
    get("test-speed").textContent = result ? t("models.test.speed", { rate: result.tokensPerSecond.toFixed(1) }) : "";
    get("test-metrics").textContent = result
      ? t("models.test.metrics", {
        first: result.firstTextMs === undefined ? "—" : `${result.firstTextMs} ms`,
        duration: result.durationMs,
        tokens: result.outputTokens,
        estimated: result.tokensEstimated ? t("models.test.estimated") : "",
      })
      : "";
    get("test-output").textContent = result?.output ?? "";
  }

  function showKey(visible) {
    apiKey.type = visible ? "text" : "password";
    const button = get("showApiKey");
    button.textContent = visible ? t("models.hideKey") : t("models.showKey");
    button.setAttribute("aria-label", visible ? t("models.hideKey.aria") : t("models.showKey.aria"));
    button.setAttribute("aria-pressed", String(visible));
  }

  function updateControls() {
    const anthropic = provider.value === "anthropic";
    get("protocol-field").hidden = anthropic;
    get("thinking-budget-field").hidden = !anthropic;
    get("effort-label").textContent = anthropic ? t("models.effort.anthropic") : t("models.effort");
    get("parameters-label").textContent = anthropic ? t("models.parameters.anthropic") : t("models.parameters");
    get("headers").hidden = !headersEnabled.checked;
    get("parameters").hidden = !parametersEnabled.checked;
    get("endpoint-label").textContent = useFullUrl.checked ? t("models.endpoint.full") : t("models.endpoint");
    get("endpoint-hint").textContent = useFullUrl.checked ? t("models.endpoint.hint.full") : t("models.endpoint.hint.base");
    const editing = dirty();
    const busy = Boolean(pending);
    const requesting = pending === "test" || pending === "discover";
    const isChat = current && state.chat === current.id;
    const isInline = current && state.inline === current.id;
    get("use").hidden = !current;
    get("chat").textContent = isChat ? t("models.useChat.current") : t("models.useChat");
    const inline = get("inline");
    inline.textContent = isInline && state.inlineEnabled ? t("models.useInline.current")
      : isInline ? t("models.useInline.enable") : t("models.useInline");
    if (isInline && !state.inlineEnabled) inline.setAttribute("aria-describedby", "inline-note");
    else inline.removeAttribute("aria-describedby");
    get("chat").disabled = busy || editing || Boolean(isChat);
    inline.disabled = busy || editing || Boolean(isInline && state.inlineEnabled);
    get("remove").hidden = !current;
    get("form-fields").disabled = busy || credentialsLoading;
    get("test").hidden = requesting;
    get("cancelTest").hidden = !requesting;
    if (!requesting) get("cancelTest").disabled = false;
    for (const id of ["remove", "reset", "add", "editor-close", ...tools]) get(id).disabled = busy;
    for (const id of ["test", "save", "discover"]) get(id).disabled = busy || credentialsLoading;
    get("export").disabled ||= !state.profiles.length;
    get("save").disabled ||= Boolean(current && !editing);
    for (const card of get("profiles").querySelectorAll("button")) card.disabled = busy;
  }

  function providerKey(profile) {
    const value = (profile.endpoint ?? "").trim();
    for (const candidate of [value, `https://${value}`]) {
      try {
        const host = new URL(candidate).hostname.toLowerCase();
        if (host) return host;
      } catch {
        // Fall through to the raw value.
      }
    }
    return value || t("models.group.ungrouped");
  }

  function modelCard(profile) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "model-card";
    card.dataset.id = profile.id;
    const name = document.createElement("strong");
    name.textContent = profile.label;
    const id = document.createElement("span");
    id.className = "model-id";
    id.textContent = profile.model;
    card.append(name, id);
    const badges = document.createElement("span");
    badges.className = "badges";
    const uses = [state.chat === profile.id && t("models.badge.chat"), state.inline === profile.id && t("models.badge.inline")]
      .filter(Boolean);
    for (const text of [state.protocols[profile.protocol]?.label, ...uses]) {
      if (!text) continue;
      const badge = document.createElement("span");
      badge.textContent = text;
      badges.append(badge);
    }
    if (badges.childElementCount) card.append(badges);
    card.addEventListener("click", () => openEditor(() => state.profiles.find(candidate => candidate.id === profile.id)));
    return card;
  }

  function renderList() {
    const list = get("profiles");
    const groups = new Map();
    for (const profile of state.profiles) {
      const key = grouping === "provider" ? providerKey(profile) : "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(profile);
    }
    list.replaceChildren(...[...groups].map(([key, profiles]) => {
      const grid = document.createElement("div");
      grid.className = "model-grid";
      grid.append(...profiles.map(modelCard));
      if (!key) return grid;
      const group = document.createElement("details");
      group.className = "model-group";
      const summary = document.createElement("summary");
      const title = document.createElement("strong");
      title.textContent = key;
      const count = document.createElement("span");
      count.textContent = String(profiles.length);
      summary.append(title, count);
      group.open = !collapsed.has(key);
      group.addEventListener("toggle", () => {
        if (group.open) collapsed.delete(key);
        else collapsed.add(key);
      });
      group.append(summary, grid);
      return group;
    }));
    get("list-message").textContent = state.profiles.length ? "" : t("models.none");
    get("list-message").hidden = Boolean(state.profiles.length);
    const providers = new Set(state.profiles.map(providerKey));
    get("grouping").hidden = providers.size < 2;
    get("group-flat").setAttribute("aria-pressed", String(grouping === "flat"));
    get("group-provider").setAttribute("aria-pressed", String(grouping === "provider"));
  }

  function labelEditor() {
    get("editor-title").textContent = current?.label ?? t("models.editor.add");
    get("save").textContent = current ? t("models.saveEdit") : t("models.save");
  }

  function relabel() {
    prophetI18n.apply(document);
    if (!state) return;
    const open = testDetails.open;
    labelEditor();
    showKey(apiKey.type === "text");
    showTestResult(testResult);
    if (testResult) testDetails.open = open;
    get("test-detail-label").textContent = testDetails.open ? t("models.test.hideDetails") : t("models.test.details");
    updateControls();
    renderList();
  }

  function showForm(profile) {
    showTestResult();
    current = profile;
    const protocolId = profile?.protocol ?? "openai-responses";
    provider.value = protocolId === "anthropic" ? "anthropic" : "openai";
    protocol.value = protocolId === "anthropic" ? "openai-responses" : protocolId;
    const values = {
      label: profile?.label ?? "", model: profile?.model ?? "", notes: profile?.notes ?? "",
      endpoint: profile?.endpoint ?? "", apiKey: "", headers: "",
      reasoningEffort: profile?.reasoningEffort ?? "", thinkingBudget: profile?.thinkingBudget ?? "",
      maxOutput: profile ? profile.maxOutput ?? "" : 384000, contextWindow: profile ? profile.contextWindow ?? "" : 1024000, includeUsage: profile?.includeUsage ?? "",
      parameters: profile?.parameters ? JSON.stringify(profile.parameters, null, 2) : "",
    };
    for (const id of formFields) get(id).value = values[id];
    useFullUrl.checked = Boolean(profile && profile.useFullUrl !== false);
    headersEnabled.checked = false;
    parametersEnabled.checked = profile?.parametersEnabled ?? Boolean(Object.keys(profile?.parameters ?? {}).length);
    showKey(false);
    credentialsLoading = Boolean(profile?.hasCredentials);
    suggestions.clear();
    labelEditor();
    initial = JSON.stringify(readForm());
    renderList();
    updateControls();
    if (credentialsLoading) send("credentials", { id: profile.id, revision: profile.revision });
  }

  function defaultProfile() {
    return state.profiles.find(profile => profile.id === state.chat) ?? state.profiles[0];
  }

  function openEditor(findProfile) {
    if (pending || editor.open) return;
    setStatus();
    showForm(findProfile());
    editor.showModal();
    document.documentElement.classList.add("modal-open");
    get("label").focus();
  }

  function requestClose() {
    if (!dirty()) {
      editor.close();
      return;
    }
    discard.returnValue = "keep";
    discard.addEventListener("close", () => { if (discard.returnValue === "discard") editor.close(); }, { once: true });
    discard.showModal();
  }

  function openAdd() {
    if (!addRequested || pending || editor.open) return;
    addRequested = false;
    openEditor(() => undefined);
  }

  function run(action, formData) {
    if (pending) return;
    if (action === "test") showTestResult();
    pending = action;
    setStatus(action === "test" ? t("models.status.testing") : action === "discover" ? t("models.status.discovering")
      : action === "save" ? t("models.status.saving") : "");
    updateControls();
    if (action === "test" || action === "discover") get("cancelTest").focus();
    const profile = current ? { id: current.id, revision: current.revision } : {};
    send(action, { ...profile, form: formData, requestId: ++requestId });
  }

  function submit(action) {
    if (credentialsLoading) return;
    if (!form.reportValidity()) return;
    run(action, readForm());
  }

  window.addEventListener("message", ({ data }) => {
    if (data.type === "state") {
      const first = !state;
      state = data;
      addRequested ||= data.add;
      if (first) {
        protocol.replaceChildren(new Option("Responses API", "openai-responses"), new Option("Chat Completions API", "openai-chat"));
        showForm(addRequested ? undefined : defaultProfile());
        get("workspace").hidden = false;
      } else {
        const updated = state.profiles.find(profile => profile.id === current?.id);
        if (current && !dirty() && !pending && updated?.revision !== current.revision) {
          showForm(updated ?? defaultProfile());
        } else {
          renderList();
          updateControls();
        }
      }
      openAdd();
    } else if (data.type === "credentials" && current?.id === data.id && current?.revision === data.revision) {
      credentialsLoading = false;
      apiKey.value = data.value?.apiKey ?? "";
      const headers = data.value?.headers ?? {};
      get("headers").value = Object.keys(headers).length ? JSON.stringify(headers, null, 2) : "";
      headersEnabled.checked = data.value?.headersEnabled !== false && Object.keys(headers).length > 0;
      initial = JSON.stringify(readForm());
      updateControls();
      if (data.error) setStatus(data.error, "error");
    } else if (data.type === "result" && data.action === pending && data.requestId === requestId) {
      pending = undefined;
      const closed = Boolean(data.id || data.removed);
      if (data.id) showForm(state.profiles.find(profile => profile.id === data.id));
      else if (data.removed) showForm(defaultProfile());
      else if (["import", "importCursor"].includes(data.action) && data.text && !current && !dirty()) showForm(defaultProfile());
      else {
        const updated = state.profiles.find(profile => profile.id === current?.id);
        if (current && !dirty() && updated?.revision !== current.revision) showForm(updated ?? defaultProfile());
        else updateControls();
      }
      if (data.models) suggestions.set(data.models);
      if (data.testResult) showTestResult(data.testResult);
      setStatus(data.error ?? data.text, data.error ? "error" : data.warning ? "warning" : "success");
      if (closed) {
        editor.close();
        setPageNotice(data.error ?? data.text, Boolean(data.error));
      } else if (data.error || data.text) status.focus();
      else get(data.action)?.focus();
      openAdd();
    }
  });

  window.addEventListener("prophet:language", relabel);

  form.addEventListener("submit", event => { event.preventDefault(); submit("save"); });
  form.addEventListener("invalid", event => {
    if (event.target === get("thinkingBudget") && get("thinking-budget-field").hidden) event.preventDefault();
  }, true);
  form.addEventListener("input", () => {
    updateControls();
    setStatus();
    if (!testDetails.hidden) showTestResult();
  });
  testDetails.addEventListener("toggle", () => {
    get("test-detail-label").textContent = testDetails.open ? t("models.test.hideDetails") : t("models.test.details");
  });
  get("model").addEventListener("change", () => {
    if (!get("label").value.trim()) get("label").value = get("model").value;
    updateControls();
  });
  get("showApiKey").addEventListener("click", () => showKey(apiKey.type === "password"));
  get("discover").addEventListener("click", () => {
    if (endpoint.reportValidity()) run("discover", readForm());
  });
  get("test").addEventListener("click", () => submit("test"));
  get("cancelTest").addEventListener("click", () => {
    const action = pending;
    if (action !== "test" && action !== "discover") return;
    pending = undefined;
    send("cancelTest", { requestId });
    setStatus(t("models.status.cancelled"));
    updateControls();
    get(action).focus();
  });
  get("add").addEventListener("click", () => {
    addRequested = true;
    openAdd();
  });
  get("reset").addEventListener("click", requestClose);
  get("editor-close").addEventListener("click", requestClose);
  editor.addEventListener("cancel", event => {
    event.preventDefault();
    if (!dropdown.close()) requestClose();
  });
  editor.addEventListener("close", () => {
    dropdown.close();
    document.documentElement.classList.remove("modal-open");
  });
  for (const [id, value] of [["group-flat", "flat"], ["group-provider", "provider"]]) {
    get(id).addEventListener("click", () => {
      grouping = value;
      renderList();
    });
  }
  for (const action of ["chat", "inline", "remove", ...tools]) get(action).addEventListener("click", () => run(action));
})();
