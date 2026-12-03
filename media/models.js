(() => {
  "use strict";
  const vscode = acquireVsCodeApi();
  const get = id => document.getElementById(id);
  const form = get("model-form");
  const dialog = get("discard-dialog");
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
  const send = (type, data) => vscode.postMessage({ type, ...data });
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

  function dirty() {
    return initial !== JSON.stringify(readForm());
  }

  function setStatus(text = "", tone = "") {
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function showTestResult(result) {
    testDetails.hidden = !result;
    testDetails.open = false;
    get("test-detail-label").textContent = "查看详情";
    get("test-speed").textContent = result ? `速度：${result.tokensPerSecond.toFixed(1)} tokens/s` : "";
    get("test-metrics").textContent = result
      ? `首字 ${result.firstTextMs === undefined ? "—" : `${result.firstTextMs} ms`} · 总耗时 ${result.durationMs} ms · 输出 ${result.outputTokens} tokens${result.tokensEstimated ? "（估算）" : ""}`
      : "";
    get("test-output").textContent = result?.output ?? "";
  }

  function showKey(visible) {
    apiKey.type = visible ? "text" : "password";
    const button = get("showApiKey");
    button.textContent = visible ? "隐藏" : "显示";
    button.setAttribute("aria-label", visible ? "隐藏 API Key" : "显示 API Key");
    button.setAttribute("aria-pressed", String(visible));
  }

  function updateControls() {
    const anthropic = provider.value === "anthropic";
    get("protocol-field").hidden = anthropic;
    get("thinking-budget-field").hidden = !anthropic;
    get("effort-label").textContent = anthropic ? "思考强度" : "推理强度";
    get("parameters-label").textContent = anthropic ? "Anthropic 额外参数" : "OpenAI 额外参数";
    get("headers").hidden = !headersEnabled.checked;
    get("parameters").hidden = !parametersEnabled.checked;
    get("endpoint-label").textContent = useFullUrl.checked ? "完整请求 URL" : "服务器地址";
    get("endpoint-hint").textContent = useFullUrl.checked
      ? "请求时原样使用此地址。"
      : "保留服务器地址，发送时按协议追加请求路径。";
    const editing = dirty();
    const busy = Boolean(pending);
    const requesting = pending === "test" || pending === "discover";
    const isChat = current && state.chat === current.id;
    const isInline = current && state.inline === current.id;
    get("use").hidden = !current;
    get("chat").textContent = isChat ? "当前聊天模型" : "用于聊天";
    get("inline").textContent = isInline && state.inlineEnabled ? "当前 TAB 补全模型" : isInline ? "启用 TAB 补全" : "用于 TAB 补全";
    get("inline-note").hidden = !isInline || state.inlineEnabled;
    get("chat").disabled = busy || editing || Boolean(isChat);
    get("inline").disabled = busy || editing || Boolean(isInline && state.inlineEnabled);
    get("reset").hidden = !editing && Boolean(current || !state.profiles.length);
    get("remove").hidden = !current;
    get("form-fields").disabled = busy || credentialsLoading;
    get("test").hidden = requesting;
    get("cancelTest").hidden = !requesting;
    if (!requesting) get("cancelTest").disabled = false;
    for (const id of ["remove", "reset", "add", "search", ...tools]) get(id).disabled = busy;
    for (const id of ["test", "save", "discover"]) get(id).disabled = busy || credentialsLoading;
    get("export").disabled ||= !state.profiles.length;
    get("save").disabled ||= Boolean(current && !editing);
    for (const button of get("profiles").querySelectorAll("button")) button.disabled = busy;
  }

  function renderList() {
    const query = get("search").value.trim().toLowerCase();
    const profiles = state.profiles.filter(profile => [profile.label, profile.model, state.protocols[profile.protocol].label]
      .some(value => value.toLowerCase().includes(query)));
    get("search").hidden = !state.profiles.length;
    get("list-message").textContent = !state.profiles.length ? "还没有保存的模型。" : !profiles.length ? "没有匹配的模型。" : "";
    get("list-message").hidden = profiles.length > 0;
    get("profiles").replaceChildren(...profiles.map(profile => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "profile";
      button.setAttribute("aria-current", String(profile.id === current?.id));
      button.disabled = Boolean(pending);

      const name = document.createElement("strong");
      name.textContent = profile.label;
      const model = document.createElement("span");
      model.className = "profile-model";
      model.textContent = profile.model;
      const uses = [state.chat === profile.id && "聊天", state.inline === profile.id && "补全"].filter(Boolean);
      button.append(name, model);
      if (uses.length) {
        const badges = document.createElement("span");
        badges.className = "badges";
        for (const use of uses) {
          const badge = document.createElement("span");
          badge.textContent = use;
          badges.append(badge);
        }
        button.append(badges);
      }
      button.addEventListener("click", () => {
        if (current?.id !== profile.id) switchForm(() => state.profiles.find(candidate => candidate.id === profile.id));
      });
      item.append(button);
      return item;
    }));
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
      maxOutput: profile?.maxOutput ?? "", contextWindow: profile?.contextWindow ?? "", includeUsage: profile?.includeUsage ?? "",
      parameters: profile?.parameters ? JSON.stringify(profile.parameters, null, 2) : "",
    };
    for (const id of formFields) get(id).value = values[id];
    useFullUrl.checked = Boolean(profile && profile.useFullUrl !== false);
    headersEnabled.checked = false;
    parametersEnabled.checked = profile?.parametersEnabled ?? Boolean(Object.keys(profile?.parameters ?? {}).length);
    showKey(false);
    credentialsLoading = Boolean(profile?.hasCredentials);
    get("discover-results").replaceChildren();
    get("editor-title").textContent = profile?.label ?? "添加模型";
    get("save").textContent = profile ? "保存修改" : "保存模型";
    initial = JSON.stringify(readForm());
    renderList();
    updateControls();
    if (credentialsLoading) send("credentials", { id: profile.id, revision: profile.revision });
  }

  function defaultProfile() {
    return state.profiles.find(profile => profile.id === state.chat) ?? state.profiles[0];
  }

  function switchForm(findProfile) {
    if (pending || dialog.open) return;
    const next = () => {
      setStatus();
      showForm(findProfile());
      get("label").focus();
    };
    if (!dirty()) {
      next();
      return;
    }
    dialog.returnValue = "keep";
    dialog.addEventListener("close", () => { if (dialog.returnValue === "discard") next(); }, { once: true });
    dialog.showModal();
  }

  function openAdd() {
    if (!addRequested || pending) return;
    addRequested = false;
    if (current) switchForm(() => undefined);
    else get("label").focus();
  }

  function run(action, formData) {
    if (pending) return;
    if (action === "test") showTestResult();
    pending = action;
    setStatus(action === "test" ? "正在测试连接…" : action === "discover" ? "正在获取模型…" : action === "save" ? "正在保存…" : "");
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
      if (data.id) showForm(state.profiles.find(profile => profile.id === data.id));
      else if (data.removed || (["import", "importCursor"].includes(data.action) && data.text && !current && !dirty())) {
        showForm(defaultProfile());
      } else {
        const updated = state.profiles.find(profile => profile.id === current?.id);
        if (current && !dirty() && updated?.revision !== current.revision) showForm(updated ?? defaultProfile());
        else updateControls();
      }
      if (data.models) get("discover-results").replaceChildren(...data.models.map(model => new Option(model, model)));
      if (data.testResult) showTestResult(data.testResult);
      setStatus(data.error ?? data.text, data.error ? "error" : data.warning ? "warning" : "success");
      if (data.error || data.text) status.focus();
      else get(data.action)?.focus();
      openAdd();
    }
  });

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
    get("test-detail-label").textContent = testDetails.open ? "收起详情" : "查看详情";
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
    setStatus("请求已取消。");
    updateControls();
    get(action).focus();
  });
  get("add").addEventListener("click", () => {
    addRequested = true;
    openAdd();
  });
  get("reset").addEventListener("click", () => switchForm(() => state.profiles.find(profile => profile.id === current?.id) ?? defaultProfile()));
  get("search").addEventListener("input", renderList);
  for (const action of ["chat", "inline", "remove", ...tools]) get(action).addEventListener("click", () => run(action));
  send("ready");
})();
