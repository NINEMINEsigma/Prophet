"use strict";

const prophetWebview = acquireVsCodeApi();
const postProphetMessage = (type, data) => prophetWebview.postMessage({ type, ...data });

(() => {
  const get = id => document.getElementById(id);
  const navigation = Array.from(document.querySelectorAll("[data-page]"));
  const fields = new Map(Array.from(document.querySelectorAll("[data-setting]"), field => [field.dataset.setting, field]));
  const detailTabs = Array.from(document.querySelectorAll("[data-detail]"));
  const kind = { chat: "聊天", inline: "补全", commit: "提交信息", test: "连接测试" };
  const usage = new UsageView(get("page-usage"), kind);
  const status = { complete: "完成", failed: "失败", cancelled: "已取消" };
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

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function notice(text, error = false) {
    const output = get("settings-status");
    output.hidden = !text;
    output.textContent = text;
    output.classList.toggle("settings-error", error);
  }

  function open(pageName, turnId) {
    if (!navigation.some(button => button.dataset.page === pageName)) return;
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
    if (page === "models") postProphetMessage("models-ready");
    if (page === "usage") postProphetMessage("settings-usage");
    if (page === "skills") loadSkills();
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
    for (const [key, field] of fields) {
      if (dirty.has(key) || pending.has(key)) continue;
      if (field.type === "checkbox") field.checked = data.values[key];
      else field.value = data.values[key];
    }
    get("data-file").textContent = data.dataFile;
    for (const [id, previous] of [["prompt-folder", promptFolder], ["skills-folder", skillsFolder]]) {
      const selector = get(id);
      const selected = previous ?? data.folder;
      selector.replaceChildren(...data.folders.map(folder => new Option(folder.name, folder.id)));
      if (data.folders.some(folder => folder.id === selected)) selector.value = selected;
      selector.hidden = data.folders.length < 2;
    }
    get("refresh-prompts").disabled = !data.trusted || !get("prompt-folder").value;
    if (page === "skills") loadSkills();
  }

  function loadSkills() {
    get("skills-refresh").disabled = true;
    get("skills-path").hidden = true;
    get("skills-status").textContent = "正在扫描工作区技能…";
    get("skills-list").hidden = get("skills-issues").hidden = true;
    postProphetMessage("settings-skills", { request: ++skillsRequest, folder: get("skills-folder").value });
  }

  function showSkills({ folderPath, trusted, skills, issues }) {
    const workspace = get("skills-path");
    workspace.hidden = !folderPath;
    workspace.textContent = folderPath ?? "";
    get("skills-refresh").disabled = !folderPath || !trusted;
    get("skills-status").textContent = !folderPath ? "请在 VS Code 中打开包含技能目录的工作区。"
      : !trusted ? "请在 VS Code 中信任此工作区以加载技能。"
      : skills.length ? `已发现 ${skills.length} 个技能。聊天中可用 $技能名 指定。`
      : "未发现可用技能。请在 .prophet/skills 或 .agents/skills 下为每个技能创建包含 SKILL.md 的目录。";
    const list = get("skills-list");
    list.hidden = !skills.length;
    const folder = get("skills-folder").value;
    list.replaceChildren(...skills.map(skill => {
      const row = element("div", undefined, "setting-row");
      const summary = element("div");
      summary.append(element("strong", skill.name), element("small", skill.description), element("small", skill.path));
      const button = element("button", "打开文件");
      button.type = "button";
      button.setAttribute("aria-label", `打开 ${skill.name} 的 SKILL.md`);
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
      ["Call ID", call.id], ["功能", kind[call.kind]], [call.kind === "chat" ? "Conversation ID" : "Session ID", call.session],
      ["Turn ID", call.turn], ["上游调用序号", call.round], ["Model ID", call.model], ["协议", call.protocol],
      ["配置地址", call.endpoint], ["最终请求地址", call.url], ["推理强度", call.reasoningEffort], ["思考预算", count(call.thinkingBudget)],
      ["状态", status[call.status]], ["HTTP 状态", call.httpStatus], ["结束原因", call.finishReason], ["开始时间", date(call.createdAt)],
      ["耗时", ms(call.duration)], ["TTFB", ms(call.ttfb)], ["TTFR", ms(call.ttfr)], ["TTFT", ms(call.ttft)],
      ["输入 Token", count(usage.input)], ["输出 Token", count(usage.output)], ["总 Token", count(total)],
      ["缓存读取 Token", count(usage.cached)], ["缓存写入 Token", count(usage.cacheWrite)], ["推理 Token", count(call.reasoning)],
      ["消息数", call.messages], ["工具数", call.tools], ["响应格式", call.format], ["请求字节数", count(call.requestBytes)],
      ["响应字节数", count(call.responseBytes)], ["响应分块数", count(call.responseChunks)], ["详细记录", call.detailed ? "已开启" : "已关闭"],
      ["错误类型", call.errorKind], ["错误信息", call.error],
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
      target.replaceChildren(
        element("p", `${count(call.requestBytes)} 字节${data.requestTruncated ? " · 已达到捕获上限" : ""}`),
        element("h3", "请求头"), payload(JSON.stringify(data.headers, null, 2)),
        element("h3", "请求体"), payload(data.requestTruncated ? data.request : prettify(data.request)),
      );
    } else if (tab === "response" && data?.response !== undefined) {
      const text = call.format === "JSON" && !data.responseTruncated ? prettify(data.response) : data.response;
      target.replaceChildren(element("p", `${count(call.responseChunks)} 个分块 · ${count(call.responseBytes)} 字节${data.responseTruncated ? " · 部分捕获" : ""}`),
        payload(text));
    } else {
      target.replaceChildren(element("p", call.detailed ? "这次调用没有可查看的内容。" : "开启详细记录后，新调用的请求和响应会显示在这里。"));
    }
  }

  function showDetail(result) {
    if (!result || result.call.id !== activeCall) {
      notice("这条调用记录已不可用。", true);
      return;
    }
    record = result;
    const detail = get("call-detail");
    get("call-detail-title").textContent = result.call.modelLabel;
    get("call-detail-caption").textContent = `${kind[result.call.kind]} · 上游调用 ${result.call.round}`;
    get("calls-table").hidden = get("calls-pagination").hidden = true;
    detail.hidden = false;
    renderDetail(detailTab);
    if (detail.dataset.focus) {
      delete detail.dataset.focus;
      get("call-detail-title").focus();
    }
  }

  window.addEventListener("message", ({ data }) => {
    switch (data.type) {
      case "settings-view": open(data.page, data.turn); break;
      case "settings-state": state(data); break;
      case "settings-result": {
        const field = fields.get(data.key);
        if (!field) break;
        pending.delete(data.key);
        if (!data.error) dirty.delete(data.key);
        field.disabled = false;
        const submit = field.form?.querySelector('[type="submit"]');
        if (submit) submit.disabled = false;
        notice(data.error ?? "设置已保存。", Boolean(data.error));
        break;
      }
      case "settings-skills": if (data.request === skillsRequest) showSkills(data); break;
      case "settings-calls": if (data.request === listRequest) callRows(data); break;
      case "settings-call": if (data.request === detailRequest && page === "calls") showDetail(data.record); break;
      case "settings-usage": usage.update(data.rows); break;
    }
  });

  for (const button of navigation) button.addEventListener("click", () => open(button.dataset.page));
  for (const field of fields.values()) {
    if (field.type === "checkbox") field.addEventListener("change", () => save(field));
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
