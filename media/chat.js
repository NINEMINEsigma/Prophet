(() => {
  "use strict";
  const vscode = acquireVsCodeApi();
  const get = id => document.getElementById(id);
  // The citation test evaluates this file in a bare VM, so the shared string table may be absent.
  const i18n = window.ProphetI18n ?? { t: key => key };
  const t = (key, params) => i18n.t(key, params);
  i18n.setLanguage?.(document.documentElement?.dataset?.prophetLang);
  const scroller = get("scroller");
  const turns = get("turns");
  const question = get("question");
  const questionFormat = get("question-format");
  const skillSuggestions = get("skill-suggestions");
  const skillMatches = get("skill-matches");
  const manageSkills = get("manage-skills");
  const skillMentionPattern = /(?<![\p{L}\p{N}_$-])\$([\p{L}\p{N}-]+)(?![\p{L}\p{N}_-])|(?<![\p{L}\p{N}_.\/\\:$-])\/([\p{L}\p{N}-]+)(?![\p{L}\p{N}_.\/\\:-])/gu;
  const model = get("model");
  const modelPicker = get("model-picker");
  const modelOptions = get("model-options");
  const contextToggle = get("context-toggle");
  const contextDetails = get("context-details");
  const contextBar = get("context-bar");
  const tokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 4 });
  const attachment = get("attachment");
  const notice = get("notice");
  const liveAnswers = new Map();
  const toolLists = new Map();
  const paths = {
    pencil: "m3 10-.5 3.5L6 13l7-7-3-3-7 7Zm6-6 3 3",
    rewind: "M6 4 2.5 7.5 6 11M3 7.5h6a4 4 0 0 1 4 4v1",
    keep: "m3.5 8 3 3 6-6",
    undo: "m4.5 4.5 7 7m0-7-7 7",
  };
  let state;
  const saved = vscode.getState() ?? {};
  const drafts = saved.drafts ?? (saved.conversation ? { [saved.conversation]: saved } : {});
  let draft = {};
  let submittingAnswer;
  let tabSignature = "";
  let modelSearch = "";
  let lastModelKey = 0;
  let contextRequest = 0;
  let contextTimer;
  let pendingFiles = [];
  let skillRequest = 0;
  let skillMenu;
  let mentionRequest = 0;
  let mentionTimer;
  let pendingMention;
  let commandNames = new Set();
  let skillNames = new Set();
  let composingQuestion = false;
  let readingImages = false;

  const send = (type, data) => vscode.postMessage({ type, conversation: state?.conversation, ...data });
  const trace = window.createProphetChatTrace?.(get, t, send);

  function keepDraft() {
    if (!state) return;
    if (state.pendingQuestion) {
      draft.answer = { id: state.pendingQuestion.id, text: question.value };
    } else {
      draft = { conversation: state.conversation, question: question.value, beforeEdit: draft.beforeEdit, inserted: draft.inserted };
    }
    drafts[state.conversation] = draft;
    vscode.setState({ drafts });
    updateSendButton();
  }

  function immediateCommand() {
    const value = question.value.trim();
    return state?.immediateCommands.some(name => value === `/${name}`);
  }

  function updateSendButton() {
    if (state?.pendingQuestion) {
      const sending = submittingAnswer === state.pendingQuestion.id;
      get("send").hidden = false;
      get("send").disabled = sending || !question.value.trim();
      get("dismiss-question").disabled = question.readOnly = sending;
      return;
    }
    const blocked = Boolean(pendingMention) || readingImages || !state || (state.busy && !immediateCommand());
    get("send").hidden = Boolean(state?.busy && blocked);
    get("send").disabled = blocked;
  }

  function respondToQuestion(dismiss) {
    const id = state?.pendingQuestion?.id;
    const answer = question.value.trim();
    if (!id || submittingAnswer === id || (!dismiss && !answer)) return;
    submittingAnswer = id;
    updateSendButton();
    notice.textContent = "";
    send(dismiss ? "dismiss-question" : "answer-question", dismiss ? { id } : { id, answer });
  }

  get("dismiss-question").addEventListener("click", () => respondToQuestion(true));

  function submit() {
    if (state?.pendingQuestion) return respondToQuestion(false);
    const value = question.value;
    if (!state || pendingMention || readingImages || (state.busy && !immediateCommand()) || (!value.trim() && !state.images?.length)) return;
    closeSkillSuggestions();
    get("send").disabled = true;
    notice.textContent = "";
    send("send", { question: value });
  }

  function followScroll() {
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 50;
    return atBottom ? () => { scroller.scrollTop = scroller.scrollHeight; } : () => {};
  }

  function requestContext(delay = 0) {
    clearTimeout(contextTimer);
    const request = ++contextRequest;
    if (!state?.selected || state.busy || state.riper) return;
    contextTimer = setTimeout(() => send("context", { request, question: question.value }), delay);
  }

  function renderContext(usage, { scope, reason, pending = false } = {}) {
    const scroll = followScroll();
    const isolated = Boolean(scope && scope.phase !== "execute");
    const scopeLabel = scope ? t("chat.context.scope", {
      phase: t(`chat.riper.phase.${scope.phase}`),
      mode: t(isolated ? "chat.context.isolated" : "chat.context.main"),
      timing: t(`chat.context.timing.${scope.timing}`),
    }) : "";
    const scopeNode = get("context-scope");
    if (scopeNode) {
      scopeNode.textContent = scopeLabel;
      scopeNode.hidden = !scopeLabel;
    }
    const total = usage ? usage.system + usage.tools + usage.conversation : 0;
    const percent = usage?.window ? total / usage.window * 100 : undefined;
    const summary = percent === undefined ? t("chat.context.title") : t("chat.context.summary", { percent: Math.round(percent) });
    const tokens = usage ? t("chat.context.total", { total: tokenCount.format(total), capacity: "" }) : "";
    contextToggle.title = [summary, scopeLabel, tokens].filter(Boolean).join(" · ");
    contextToggle.setAttribute("aria-label", contextToggle.title);
    contextToggle.classList.toggle("over-budget", Boolean(usage?.overBudget));
    get("context-ring").setAttribute("stroke-dasharray", `${Math.min(100, percent ?? 0)} 100`);
    get("context-summary").hidden = !usage;
    get("context-breakdown").hidden = !usage;
    contextBar.hidden = percent === undefined;
    const note = get("context-note");
    let noteText;
    if (usage) {
      get("context-percent").textContent = percent === undefined ? t("chat.context.estimated") : t("chat.context.percent", { percent: Math.round(percent) });
      const capacity = usage.window ? ` / ${tokenCount.format(usage.window)}` : "";
      get("context-total").textContent = t("chat.context.total", { total: tokenCount.format(total), capacity });
      const conversationLabel = get("context-conversation-label");
      if (conversationLabel) conversationLabel.textContent = t(isolated ? "chat.context.phaseMessages" : "chat.context.conversation");
      const taskLabel = get("context-task-label");
      // The task is already included in conversation; split it out only for the display.
      const task = taskLabel ? Math.max(0, Math.min(usage.task ?? 0, usage.conversation)) : 0;
      if (taskLabel) taskLabel.hidden = !task;
      const categories = [["system", usage.system], ["tools", usage.tools], ["conversation", usage.conversation - task]];
      if (taskLabel) categories.push(["task", task]);
      categories.forEach(([category, count], index) => {
        const value = get(`context-${category}`);
        value.textContent = tokenCount.format(count);
        if (category === "task") value.hidden = !task;
        const segment = contextBar.children[index];
        segment.hidden = !count;
        segment.style.width = `${100 * count / Math.max(usage.window ?? 0, total, 1)}%`;
      });
      noteText = usage.overBudget ? t("chat.context.note.overBudget")
        : usage.omittedTurns ? scope ? t("chat.trace.contextOmitted", { count: usage.omittedTurns })
          : t("chat.context.note.omitted", { count: usage.omittedTurns,
            action: t(state.overflow === "summary" ? "chat.context.action.summarized" : "chat.context.action.excluded") })
          : usage.window === undefined ? t("chat.context.note.noWindow") : "";
    } else {
      noteText = t(reason === "no-model-request" ? "chat.context.note.noModelRequest"
        : reason === "not-recorded" ? "chat.context.note.notRecorded"
          : pending && reason !== "unavailable" ? "chat.context.note.estimating" : "chat.context.note.unavailable");
    }
    if (note.textContent !== noteText) note.textContent = noteText;
    note.hidden = !noteText;
    scroll();
  }

  function showContext(open, restoreFocus = false) {
    const scroll = followScroll();
    contextDetails.hidden = !open;
    contextToggle.setAttribute("aria-expanded", String(open));
    if (restoreFocus) contextToggle.focus({ preventScroll: true });
    if (open) requestContext();
    scroll();
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function skillMention() {
    const cursor = question.selectionStart;
    if (state?.pendingQuestion || question.disabled || composingQuestion || cursor !== question.selectionEnd) return;
    const before = question.value.slice(0, cursor);
    const at = !state?.busy && /(?<![a-zA-Z0-9_@])@([^\s@⟦⟧]*)$/u.exec(before);
    if (at && before.lastIndexOf("⟦") <= before.lastIndexOf("⟧")) {
      return { start: at.index, end: cursor, marker: "@", query: at[1] };
    }
    const token = /(?<![\p{L}\p{N}_$-])(\$)([\p{L}\p{N}-]*)$/u.exec(before)
      ?? /(?<![\p{L}\p{N}_.\/\\:$-])(\/)([\p{L}\p{N}-]*)$/u.exec(before);
    if (!token || token.index + token[0].length !== cursor) return;
    const suffix = /^[\p{L}\p{N}-]*/u.exec(question.value.slice(cursor))[0];
    const end = cursor + suffix.length;
    if (token[1] === "/" && /^[_.\/\\:]/.test(question.value.slice(end))) return;
    return { start: token.index, end, marker: token[1], query: token[2] };
  }

  function requestWorkspaceSkills() {
    const request = ++skillRequest;
    send("workspace-skills", { request });
    return request;
  }

  function syncQuestionFormat() {
    if (questionFormat.hidden) return;
    questionFormat.style.width = `${question.clientWidth}px`;
    questionFormat.scrollTop = question.scrollTop;
    questionFormat.scrollLeft = question.scrollLeft;
  }

  function referenceMatches(value, tokens) {
    const known = new Set(tokens);
    return [...value.matchAll(/⟦[^⟦⟧]*⟧/gu)].filter(match => known.has(match[0]));
  }

  function referenceLink(token, turn) {
    const link = element("a", "selection-link", token);
    link.href = "#";
    link.title = t("chat.reference.open");
    link.addEventListener("mousedown", event => event.preventDefault());
    link.addEventListener("click", event => {
      event.preventDefault();
      send("open-selection", { token, turn });
    });
    return link;
  }

  function renderSkillTokens() {
    const value = state?.pendingQuestion ? "" : question.value;
    const matches = composingQuestion ? [] : [...value.matchAll(skillMentionPattern)]
      .filter(match => match.index !== skillMenu?.start && (skillNames.has(match[1] ?? match[2])
        || (match[2] && !value.slice(0, match.index).trim() && commandNames.has(match[2]))));
    const refs = referenceMatches(value, state?.referenceTokens);
    const tokens = [...matches, ...refs].sort((a, b) => a.index - b.index);
    questionFormat.hidden = !tokens.length;
    question.classList.toggle("show-skill-tokens", Boolean(tokens.length));
    if (!tokens.length) {
      questionFormat.replaceChildren();
      return;
    }
    const formatted = document.createDocumentFragment();
    let offset = 0;
    for (const match of tokens) {
      if (match.index < offset) continue;
      const node = match[0].startsWith("⟦") ? referenceLink(match[0]) : element("span", "skill-token", match[0]);
      formatted.append(value.slice(offset, match.index), node);
      offset = match.index + match[0].length;
    }
    formatted.append(value.slice(offset), "\u200b");
    questionFormat.replaceChildren(formatted);
    syncQuestionFormat();
  }

  function closeSkillSuggestions() {
    clearTimeout(mentionTimer);
    skillMenu = undefined;
    skillSuggestions.hidden = true;
    question.removeAttribute("aria-activedescendant");
    renderSkillTokens();
  }

  function openSkillsSettings() {
    closeSkillSuggestions();
    send("manage-skills");
  }

  function highlightSkill(index, scroll = false) {
    skillMenu.selected = index;
    const options = [...skillMatches.querySelectorAll("[data-skill-index]")];
    if (!manageSkills.hidden) options.push(manageSkills);
    for (const [position, option] of options.entries()) {
      option.setAttribute("aria-selected", String(position === index));
    }
    const option = options[index];
    if (option) question.setAttribute("aria-activedescendant", option.id);
    else question.removeAttribute("aria-activedescendant");
    if (scroll) option?.scrollIntoView({ block: "nearest" });
  }

  function showSkillSuggestions(mention) {
    skillMenu.query = mention.query;
    const query = mention.query.toLowerCase();
    const { skills } = skillMenu;
    const commands = mention.marker === "/" && !question.value.slice(0, mention.start).trim() ? skillMenu.commands ?? [] : [];
    const matching = items => items.filter(item => item.name.toLowerCase().includes(query));
    const matchingSkills = matching(skills ?? []);
    const matches = [];
    const groups = [];
    function group(label) {
      const node = element("div", "suggestion-group");
      node.setAttribute("role", "group");
      node.setAttribute("aria-label", label);
      node.append(element("div", "suggestion-heading", label));
      groups.push(node);
      return node;
    }
    function option(node, entry) {
      const index = matches.push(entry) - 1;
      const row = element("div", "skill-option");
      row.id = `skill-option-${index}`;
      row.dataset.skillIndex = String(index);
      row.setAttribute("role", "option");
      node.append(row);
      return row;
    }
    function addMatch(node, item, marker) {
      const row = option(node, { ...item, marker });
      const title = element("span", "skill-name");
      const label = `${marker}${item.name}`;
      if (query) {
        const start = item.name.toLowerCase().indexOf(query) + 1;
        const end = start + query.length;
        title.append(label.slice(0, start), element("span", "skill-match", label.slice(start, end)), label.slice(end));
      } else title.textContent = label;
      row.title = item.description;
      row.append(title, element("small", "skill-description", item.description));
    }
    manageSkills.hidden = mention.marker === "@";
    if (mention.marker === "@") {
      for (const [kind, heading] of [["up", t("chat.suggest.location")], ["directory", t("chat.suggest.folder")], ["browse", t("chat.suggest.browse")],
        ["conversation", t("chat.suggest.conversation")], ["file", t("chat.suggest.file")]]) {
        const items = kind === "up" && skillMenu.path?.length ? [{ kind, name: t("chat.suggest.back") }]
          : (skillMenu.items ?? []).filter(item => item.kind === kind);
        if (!items.length) continue;
        const node = group(heading);
        for (const item of items) {
          const container = kind === "browse" ? element("div", "folder-options") : node;
          if (container !== node) node.append(container);
          const row = option(container, item);
          row.title = item.name;
          row.append(element("span", "skill-name", kind === "browse" ? item.name + "  ›" : item.name));
          if (kind === "browse") {
            const attach = option(container, { kind: "directory", id: item.id });
            attach.classList.add("folder-reference");
            attach.textContent = t("chat.suggest.referenceFolder");
            attach.setAttribute("aria-label", t("chat.suggest.referenceFolder.aria", { name: item.name }));
          }
          if (item.description) row.append(element("small", "skill-description", item.description));
        }
      }
    }
    if (matchingSkills.length) {
      const node = group(t("chat.suggest.skills"));
      const visible = query || skillMenu.expanded ? matchingSkills : matchingSkills.slice(0, 3);
      for (const item of visible) addMatch(node, item, commands.some(command => command.name === item.name) ? "$" : mention.marker);
      if (visible.length < matchingSkills.length) {
        const more = option(node, { expand: true });
        more.classList.add("show-more");
        more.textContent = t("chat.suggest.more", { count: matchingSkills.length - visible.length });
      }
    }
    const matchingCommands = matching(commands);
    if (matchingCommands.length) {
      const node = group(t("chat.suggest.commands"));
      for (const item of matchingCommands) addMatch(node, item, "/");
    }
    skillMenu.matches = matches;
    const status = get("skill-status");
    status.hidden = matches.length > 0;
    status.textContent = t((skills || skillMenu.items) ? "chat.suggest.none" : "chat.suggest.loading");
    skillMatches.hidden = !matches.length;
    skillMatches.replaceChildren(...groups);
    skillSuggestions.hidden = false;
    highlightSkill(matches.length ? 0 : -1);
    get("skill-options").scrollTop = 0;
    renderSkillTokens();
  }

  function updateSkillSuggestions() {
    const mention = skillMention();
    if (!mention) return closeSkillSuggestions();
    if (mention.marker === "@") {
      if (skillMenu?.marker !== "@" || skillMenu.start !== mention.start || skillMenu.query !== mention.query) {
        const request = ++mentionRequest;
        clearTimeout(mentionTimer);
        const path = skillMenu?.marker === "@" && skillMenu.start === mention.start ? skillMenu.path : [];
        skillMenu = { start: mention.start, marker: "@", request, path };
        mentionTimer = setTimeout(() => send("mention-options", { request, query: mention.query, directory: path?.at(-1) }), 100);
      }
    } else if (skillMenu?.start !== mention.start || skillMenu.marker !== mention.marker) {
      clearTimeout(mentionTimer);
      skillMenu = { start: mention.start, marker: mention.marker, request: requestWorkspaceSkills() };
    }
    showSkillSuggestions(mention);
  }

  function resolveReference(resource, start = question.selectionStart, end = question.selectionEnd) {
    if (!state || state.busy || pendingMention) return;
    pendingMention = { request: ++mentionRequest, start, end, value: question.value };
    question.readOnly = true;
    closeSkillSuggestions();
    updateSendButton();
    notice.textContent = "";
    send("resolve-mention", { request: pendingMention.request, ...resource });
  }

  function insertSkill(index) {
    if (!manageSkills.hidden && index === skillMenu?.matches.length) return openSkillsSettings();
    const skill = skillMenu?.matches[index];
    const mention = skillMention();
    if (!skill || !mention || skillMenu.start !== mention.start) return;
    if (mention.marker === "@") {
      if (skill.kind === "browse" || skill.kind === "up") {
        const path = skillMenu.path ?? [];
        skillMenu.path = skill.kind === "up" ? path.slice(0, -1) : [...path, skill.id];
        question.setRangeText("@", mention.start, mention.end, "end");
        skillMenu.query = undefined;
        keepDraft();
        updateSkillSuggestions();
        return;
      }
      if (!skill.kind || pendingMention) return;
      resolveReference({ kind: skill.kind, id: skill.id }, mention.start, mention.end);
      return;
    }
    if (skill.expand) {
      skillMenu.expanded = true;
      showSkillSuggestions(mention);
      highlightSkill(index, true);
      return;
    }
    closeSkillSuggestions();
    const existingSpace = /[ \t]/.test(question.value.charAt(mention.end));
    question.setRangeText(`${skill.marker}${skill.name}${existingSpace ? "" : " "}`, mention.start, mention.end, "end");
    if (existingSpace) {
      const next = question.selectionEnd + 1;
      question.setSelectionRange(next, next);
    }
    renderSkillTokens();
    keepDraft();
    requestContext(200);
  }

  function renderPendingFiles(files) {
    if (JSON.stringify(files) === JSON.stringify(pendingFiles)) return;
    pendingFiles = files;
    const scroll = followScroll();
    const panel = get("pending-review");
    const list = get("pending-review-files");
    const focused = document.activeElement?.dataset?.reviewId;
    panel.hidden = files.length === 0;
    get("pending-review-label").textContent = `${t("chat.pending.label")} · ${t(files.length === 1 ? "chat.pending.countOne" : "chat.pending.count", { count: files.length })}`;
    get("undo-all").disabled = files.every(file => file.conflict);
    get("undo-all").title = t(files.some(file => file.conflict) ? "chat.pending.undoAllSafe" : "chat.pending.undoAll");
    get("undo-all").setAttribute("aria-label", get("undo-all").title);
    list.replaceChildren(...files.map(file => {
      const { id, name, path, added, removed, conflict } = file;
      const row = element("li", "pending-file-row");
      const button = element("button", "pending-file");
      button.type = "button";
      button.title = path;
      button.dataset.reviewId = id;
      button.setAttribute("aria-label", t("chat.pending.file", { path, added, removed }));
      button.append(element("span", "pending-file-name", name),
        element("span", "pending-added", `+${added}`), element("span", "pending-removed", `−${removed}`));
      button.addEventListener("click", () => send("review-file", { id }));
      row.append(button, fileDecision(file, false), fileDecision(file, true));
      return row;
    }));
    if (focused) Array.from(list.querySelectorAll("button")).find(button => button.dataset.reviewId === focused)?.focus();
    scroll();
  }

  function actionGlyph(glyph) {
    const ns = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(ns, "svg");
    icon.setAttribute("class", "glyph");
    icon.setAttribute("viewBox", "0 0 16 16");
    icon.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", paths[glyph]);
    icon.append(path);
    return icon;
  }

  function decideFiles(files, undo) {
    notice.textContent = "";
    send("review-files", { files: files.map(({ id, revision }) => ({ id, revision })), undo });
  }

  function fileDecision(file, undo) {
    const glyph = undo ? "undo" : "keep";
    const button = element("button", `icon pending-${glyph}`);
    button.type = "button";
    button.disabled = undo && file.conflict;
    button.title = button.disabled ? t("chat.pending.undoConflict", { path: file.path }) : t(undo ? "chat.pending.undo" : "chat.pending.keep", { path: file.path });
    button.setAttribute("aria-label", button.title);
    button.append(actionGlyph(glyph));
    button.addEventListener("click", () => decideFiles([file], undo));
    return button;
  }

  function turnAction(label, glyph, type, turn, head) {
    const button = element("button", "icon");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(actionGlyph(glyph));
    button.addEventListener("click", () => {
      notice.textContent = "";
      send(type, { id: turn.id, head, conversation: state.conversation, hasDraft: Boolean(question.value.trim() || state.attachment || state.images?.length) });
    });
    return button;
  }

  function focusModelOption(option) {
    option.focus({ preventScroll: true });
    option.scrollIntoView({ block: "nearest" });
  }

  function renderModelOptions() {
    const focused = document.activeElement;
    const focusedId = modelOptions.contains(focused) ? focused.value : undefined;
    if (focusedId !== undefined) model.focus({ preventScroll: true });
    const options = state.models.map(profile => {
      const option = element("button", "model-option");
      option.type = "button";
      option.tabIndex = -1;
      option.value = profile.id;
      option.title = profile.label;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(profile.id === state.selected));
      option.append(element("span", "", profile.label));
      return option;
    });
    modelOptions.replaceChildren(...options);
    focusModelOption(options.find(option => option.value === focusedId)
      ?? options.find(option => option.value === state.selected) ?? options[0]);
  }

  function openModelOptions() {
    if (model.disabled) return;
    modelOptions.hidden = false;
    model.setAttribute("aria-expanded", "true");
    renderModelOptions();
  }

  function closeModelOptions(restoreFocus = false) {
    if (modelOptions.hidden) return;
    if (restoreFocus) model.focus({ preventScroll: true });
    modelOptions.hidden = true;
    model.setAttribute("aria-expanded", "false");
    modelSearch = "";
  }

  function searchModelOptions(event) {
    if (event.key.length !== 1 || event.key === " " || event.isComposing
      || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLocaleLowerCase();
    const now = performance.now();
    const extending = now - lastModelKey < 700 && modelSearch && modelSearch !== key;
    modelSearch = extending ? modelSearch + key : key;
    lastModelKey = now;
    const options = [...modelOptions.children];
    const start = options.indexOf(event.target) + (extending ? 0 : 1);
    const match = [...options.slice(start), ...options.slice(0, start)]
      .find(option => option.textContent.toLocaleLowerCase().startsWith(modelSearch));
    if (match) focusModelOption(match);
  }

  function renderDiff(code, block) {
    const lines = block.split(/\r?\n/);
    const hasHunks = lines.some(line => line.startsWith("@@ "));
    let before;
    let after;
    let beforeRemaining = 0;
    let afterRemaining = 0;
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      let number;
      let change;
      if (hunk) {
        before = Number(hunk[1]);
        beforeRemaining = Number(hunk[2] ?? 1);
        after = Number(hunk[3]);
        afterRemaining = Number(hunk[4] ?? 1);
      } else if (line.startsWith("diff --git ")) {
        beforeRemaining = afterRemaining = 0;
      } else {
        if (line.startsWith("+") && (afterRemaining || (!hasHunks && !line.startsWith("+++ ")))) {
          change = "added";
          if (afterRemaining) {
            number = after++;
            afterRemaining--;
          }
          added++;
        } else if (line.startsWith("-") && (beforeRemaining || (!hasHunks && !line.startsWith("--- ")))) {
          change = "removed";
          if (beforeRemaining) {
            number = before++;
            beforeRemaining--;
          }
          removed++;
        } else if (beforeRemaining && afterRemaining && line.startsWith(" ")) {
          before++;
          number = after++;
          beforeRemaining--;
          afterRemaining--;
        }
      }
      const row = element("span", change ? "diff-line " + change : "diff-line");
      if (hasHunks) {
        const gutter = element("span", "line-number", number?.toString());
        gutter.setAttribute("aria-hidden", "true");
        row.append(gutter);
      }
      row.append(document.createTextNode(line));
      code.append(row);
    }
    return { added, removed };
  }

  function codeCard(block, info) {
    const [language, ...name] = info.split(/\s+/);
    const diff = /^(diff|patch)$/i.test(language);
    const card = element("figure", "code-card");
    const pre = element("pre", diff ? "code diff" : "code");
    const code = element("code");
    pre.append(code);
    if (diff) {
      const { added, removed } = renderDiff(code, block);
      const path = /^\+\+\+ (?!\/dev\/null)(?:b\/)?([^\t\r\n]+)/m.exec(block)?.[1]
        ?? /^--- (?!\/dev\/null)(?:a\/)?([^\t\r\n]+)/m.exec(block)?.[1];
      const header = element("figcaption", "code-heading");
      header.append(element("strong", "", name.join(" ") || path || t("chat.code.diff")));
      if (added) header.append(element("span", "added", "+" + added));
      if (removed) header.append(element("span", "removed", "−" + removed));
      card.append(header);
    } else {
      code.textContent = block;
      if (info) card.append(element("figcaption", "code-heading", info));
    }
    card.append(pre);
    return card;
  }

  const markdown = window.markdownit({ html: false, breaks: true, linkify: true });
  // Compressed summaries can be adjacent bold titles, soft breaks, or separate
  // paragraphs. Group title-only paragraphs before parsing inline Markdown.
  markdown.core.ruler.before("inline", "reasoning_steps", state => {
    if (!state.env.reasoning || state.inlineMode) return;
    const tokens = state.tokens;
    const titlesAt = index => {
      const open = tokens[index];
      const inline = tokens[index + 1];
      if (open?.type !== "paragraph_open" || open.level !== 0 || inline?.type !== "inline") return;
      const content = inline.content.trim();
      if (!/^(?:\*\*[^*\r\n]+\*\*\s*)+$/.test(content)) return;
      return content.match(/\*\*[^*\r\n]+\*\*/g);
    };
    for (let start = 0; start < tokens.length;) {
      const titles = titlesAt(start);
      if (!titles) { start++; continue; }
      let end = start + 3;
      for (let next; (next = titlesAt(end)); end += 3) titles.push(...next);
      if (titles.length < 2) { start = end; continue; }
      const list = [];
      state.md.block.parse(titles.map(title => `- ${title}`).join("\n"), state.md, state.env, list);
      list[0].attrSet("class", "reasoning-steps");
      tokens.splice(start, end - start, ...list);
      start += list.length;
    }
  });
  const workspaceLink = /^(?!\/)(?:[^\\:#?\s]+(?:#[^\\#\s]+)?|#[^\\#\s]+)$/;
  const externalLink = /^(https?:\/\/|mailto:)/i;

  function workspaceDestination(url) {
    if (workspaceLink.test(url)) return url;
    // Treat relative file citations like path.ts:3-5 as line anchors, never as URL schemes.
    const match = /^(?!\/)([^\\:#?\s]*[./][^\\:#?\s]+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(url);
    if (!match) return;
    const [, path, start, end] = match;
    return `${path}#L${start}${end ? `-L${end}` : ""}`;
  }

  markdown.validateLink = url => externalLink.test(url) || Boolean(workspaceDestination(url));

  // Recover line citations whose opening parenthesis was escaped by the model.
  markdown.inline.ruler.before("link", "escaped_file_link", (state, silent) => {
    const { src, pos, posMax, md } = state;
    if (src[pos] !== "[" || src[pos - 1] === "!" || state.linkLevel) return false;
    const labelEnd = md.helpers.parseLinkLabel(state, pos, true);
    if (labelEnd < 0 || !src.startsWith("\\(", labelEnd + 1)) return false;
    const destination = /^\\\(([^()\s\\]+)\\?\)/.exec(src.slice(labelEnd + 1, posMax));
    if (!destination) return false;
    const href = workspaceDestination(md.normalizeLink(md.utils.unescapeAll(destination[1])));
    if (!href?.includes("#")) return false;

    if (!silent) {
      state.pos = pos + 1;
      state.posMax = labelEnd;
      state.push("link_open", "a", 1).attrSet("href", href);
      state.linkLevel++;
      md.inline.tokenize(state);
      state.linkLevel--;
      state.push("link_close", "a", -1);
      state.posMax = posMax;
    }
    state.pos = labelEnd + 1 + destination[0].length;
    return true;
  });

  const rules = markdown.renderer.rules;
  rules.link_open = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const href = token.attrGet("href");
    const target = href && workspaceDestination(href);
    if (target) {
      token.attrSet("href", "#");
      token.attrSet("data-workspace-link", target);
      if (!token.attrGet("title")) token.attrSet("title", target);
    }
    return renderer.renderToken(tokens, index, options);
  };
  rules.fence = rules.code_block = (tokens, index) => {
    const { content, info } = tokens[index];
    return codeCard(content.replace(/\n$/, ""), markdown.utils.unescapeAll(info).trim()).outerHTML;
  };
  // Keep model-supplied image URLs from triggering loads when a reply is displayed.
  rules.image = (tokens, index, options, env, renderer) =>
    markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children, options, env));

  rules.table_open = () => '<div class="table-scroll"><table>';
  rules.table_close = () => "</table></div>";
  rules.th_open = rules.td_open = (tokens, index) => {
    const token = tokens[index];
    const align = /^text-align:(left|center|right)$/.exec(token.attrGet("style"))?.[1];
    return align ? `<${token.tag} class="align-${align}">` : `<${token.tag}>`;
  };

  function formatAnswer(node, text) {
    node.innerHTML = markdown.render(text);
  }

  turns.addEventListener("click", event => {
    const link = event.target.closest(".answer a[data-workspace-link]");
    if (!link) return;
    event.preventDefault();
    event.stopPropagation();
    notice.textContent = "";
    send("open-file-link", { href: link.dataset.workspaceLink });
  });

  const toolNames = {
    list_files: "chat.tool.list_files", search_text: "chat.tool.search_text", read_file: "chat.tool.read_file", read_media: "chat.tool.read_media",
    load_skill: "chat.tool.load_skill", workspace_symbols: "chat.tool.workspace_symbols", diagnostics: "chat.tool.diagnostics",
    replace_text: "chat.tool.replace_text", create_file: "chat.tool.create_file", run_terminal: "chat.tool.run_terminal",
    ask_user: "chat.tool.ask_user", update_plan: "chat.tool.update_plan", run_subagent: "chat.tool.run_subagent",
    run_temporary_subagent: "chat.tool.run_temporary_subagent", wait_subagent: "chat.tool.wait_subagent",
    read_conversation: "chat.tool.read_conversation",
  };
  const toolLabel = name => Object.hasOwn(toolNames, name) ? t(toolNames[name]) : name;

  function toolText(text, label) {
    const pre = element("pre", "code", text);
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", label);
    return pre;
  }

  function toolArguments(tool) {
    try { return JSON.parse(tool.request?.arguments); } catch { return undefined; }
  }

  function editPreview(tool, args) {
    const lines = text => text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
    let edit = tool.edit;
    let label = args?.path || t("chat.code.diff");
    if (tool.name === "create_file" && typeof args?.content === "string") {
      edit = { startLine: 1, before: [], after: lines(args.content) };
    } else if (tool.name === "replace_text" && !edit && typeof args?.old_text === "string" && typeof args?.new_text === "string") {
      const startLine = /^Edited [^\r\n]+:(\d+)\./.exec(tool.output)?.[1];
      if (!startLine) return;
      edit = { startLine: Number(startLine), before: lines(args.old_text), after: lines(args.new_text) };
      label = t("chat.tool.requestedChange");
    }
    if (!edit) return;
    const { before, after, startLine } = edit;
    let first = 0;
    let lastBefore = before.length;
    let lastAfter = after.length;
    while (first < lastBefore && first < lastAfter && before[first] === after[first]) first++;
    while (first < lastBefore && first < lastAfter && before[lastBefore - 1] === after[lastAfter - 1]) {
      lastBefore--;
      lastAfter--;
    }
    const removed = before.slice(first, lastBefore);
    const added = after.slice(first, lastAfter);
    if (!removed.length && !added.length) return;
    const line = startLine + first;
    const hunk = `@@ -${removed.length ? line : line - 1},${removed.length} +${added.length ? line : line - 1},${added.length} @@`;
    const card = codeCard([hunk, ...removed.map(text => "-" + text), ...added.map(text => "+" + text)].join("\n"), "diff " + label);
    const pre = card.querySelector("pre");
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", t("chat.tool.fileChanges.aria"));
    return card;
  }

  function filePreview(output) {
    const [heading, ...lines] = output.split("\n");
    if (!lines.length || !/^\d+: /.test(lines[0])) return;
    const card = element("figure", "code-card");
    const pre = toolText("", t("chat.tool.fileContents.aria"));
    pre.classList.add("diff");
    const code = element("code");
    for (const line of lines) {
      const numbered = /^(\d+): ([\s\S]*)$/.exec(line);
      const row = element("span", "diff-line");
      if (numbered) {
        const gutter = element("span", "line-number", numbered[1]);
        gutter.setAttribute("aria-hidden", "true");
        row.append(gutter, document.createTextNode(numbered[2]));
      } else row.textContent = line;
      code.append(row);
    }
    pre.append(code);
    card.append(element("figcaption", "code-heading", heading), pre);
    return card;
  }

  function planPreview(steps) {
    if (!Array.isArray(steps) || !steps.length) return;
    const list = element("ul", "tool-plan");
    list.tabIndex = 0;
    list.setAttribute("aria-label", t("chat.tool.plan.aria"));
    const states = { complete: ["✓", t("chat.plan.complete")], in_progress: ["→", t("chat.plan.inProgress")], pending: ["○", t("chat.plan.pending")] };
    for (const step of steps) {
      if (typeof step?.title !== "string" || !Object.hasOwn(states, step.status)) return;
      const [symbol, status] = states[step.status];
      const item = element("li");
      const marker = element("span", "tool-plan-marker", symbol);
      marker.title = status;
      marker.setAttribute("role", "img");
      marker.setAttribute("aria-label", status);
      item.append(marker, element("span", "", step.title));
      list.append(item);
    }
    return list;
  }

  function createToolCard(initiallyOpen) {
    const node = element("details", "tool");
    const summary = element("summary");
    const name = element("strong");
    const title = element("span", "tool-title");
    const status = element("span", "tool-status");
    summary.append(name, title, status);
    node.append(summary);
    node.open = initiallyOpen;

    let current;
    let statusText;
    let body;
    let raw = false;
    const heading = element("span", "", t("chat.tool.output"));
    const request = element("div", "tool-section-content");
    const outputHeader = element("div", "tool-section-header", t("chat.tool.output"));
    const output = element("div", "tool-section-content");
    const toggle = element("button", "subtle tool-view-toggle", t("chat.tool.raw"));
    toggle.type = "button";
    toggle.title = t("chat.tool.raw.title");
    toggle.setAttribute("aria-pressed", "false");

    function renderRequest() {
      const args = current.request?.arguments;
      const meta = element("div", "tool-request-meta");
      meta.append(element("code", "", current.name));
      if (current.request?.id) meta.append(element("span", "", current.request.id));
      request.replaceChildren(meta, args ? toolText(args, t("chat.tool.arguments"))
        : element("div", "tool-placeholder", t(args === undefined ? "chat.tool.arguments.unavailable" : "chat.tool.arguments.empty")));
    }

    function renderOutput() {
      if (current.output === undefined || current.output === "") {
        output.replaceChildren(element("div", "tool-placeholder", current.output === "" || current.status !== "running" ? t("chat.tool.noOutput") : statusText));
        return;
      }
      let preview;
      if (!raw && current.status === "complete") {
        if (current.name === "ask_user") {
          const prompt = toolArguments(current)?.question;
          if (typeof prompt === "string") {
            preview = element("div", "ask-exchange", prompt);
            if (current.output === "The user dismissed the question.") {
              preview.append(element("strong", "", t("chat.ask.skipped")));
            } else {
              preview.append(element("strong", "", t("chat.ask.answer")), current.output);
            }
          }
        }
        if (current.name === "read_file") preview = filePreview(current.output);
        if (current.name === "update_plan") preview = planPreview(toolArguments(current)?.steps);
        if (current.name === "replace_text" || current.name === "create_file") {
          const diff = editPreview(current, toolArguments(current));
          if (diff) {
            output.replaceChildren(element("div", "tool-output-message", current.output), diff);
            return;
          }
        }
      }
      output.replaceChildren(preview ?? toolText(current.output, t("chat.tool.output.aria")));
    }

    function renderBody() {
      if (!node.open || body) return;
      body = element("div", "tool-body");
      const header = element("div", "tool-section-header");
      header.append(heading, toggle);
      request.hidden = outputHeader.hidden = true;
      body.append(header, request, outputHeader, output);
      node.append(body);
      renderOutput();
    }

    toggle.addEventListener("click", () => {
      raw = !raw;
      toggle.setAttribute("aria-pressed", String(raw));
      toggle.title = t(raw ? "chat.tool.preview.title" : "chat.tool.raw.title");
      heading.textContent = t(raw ? "chat.tool.request" : "chat.tool.output");
      request.hidden = outputHeader.hidden = !raw;
      if (raw) renderRequest();
      renderOutput();
    });
    node.addEventListener("toggle", renderBody);

    function update(tool, running) {
      const message = tool.status === "running" ? t(running ? "chat.tool.status.running" : "chat.tool.status.interrupted")
        : tool.status === "failed" ? t("chat.tool.status.failed") : t("chat.tool.status.complete");
      const requestChanged = current?.request?.arguments !== tool.request?.arguments || current?.request?.id !== tool.request?.id;
      const outputChanged = requestChanged || current?.output !== tool.output || statusText !== message;
      current = tool;
      statusText = message;
      const label = toolLabel(tool.name);
      if (name.textContent !== label) name.textContent = label;
      if (title.textContent !== tool.title) title.textContent = title.title = tool.title;
      if (status.textContent !== message) {
        status.textContent = message;
        status.className = tool.status === "running" && !running ? "tool-status" : `tool-status ${tool.status}`;
      }
      if (!body) renderBody();
      else {
        if (raw && requestChanged) renderRequest();
        if (outputChanged) renderOutput();
      }
    }

    return { node, update };
  }

  function foldableToolChain(timeline, running, status) {
    // A restored turn can still have a "running" status without an active request.
    if (running || status === "failed") return;
    const end = timeline.findLastIndex(part => part.kind === "tool") + 1;
    if (!end) return;
    // Completed turns still need a final response; stopped or interrupted turns may not have one.
    if (status === "complete" && !timeline.slice(end).some(part => part.kind === "text" && part.text.trim())) return;
    return { end, count: timeline.filter(part => part.kind === "tool").length };
  }

  function placeTimelineNode(parent, node, previous) {
    const next = previous ? previous.nextElementSibling : parent.firstElementChild;
    if (node !== next) parent.insertBefore(node, next);
  }

  const belongsInChat = part => part.kind === "tool" || ((part.kind === "text" || part.kind === "reasoning") && part.subagent === undefined);

  function chatTimeline(timeline) {
    if (timeline.every(belongsInChat)) return timeline;
    const visible = [];
    for (const part of timeline) {
      if (!belongsInChat(part)) continue;
      const previous = visible.at(-1);
      // Background output can split one Markdown message into several trace steps.
      if (part.kind !== "tool" && previous?.kind === part.kind) {
        visible[visible.length - 1] = { ...previous, text: previous.text + part.text };
      } else visible.push(part);
    }
    return visible;
  }

  function renderTimeline(list, timeline, activity, running, status) {
    if (!list.phases) return renderParts(list, timeline, activity, running, status);
    // Split before filtering hidden subagent events: offsets refer to the raw timeline.
    list.phases.forEach(({ at, phase }, index) => {
      const next = list.phases[index + 1];
      let group = list.groups[index];
      if (!group) {
        const section = element("section", "riper-section");
        section.dataset.phase = phase;
        const title = element("div", "riper-divider", `RIPER · ${t(`chat.riper.phase.${phase}`)}`);
        const node = element("div", "reply-timeline");
        section.append(title, node);
        list.node.append(section);
        group = list.groups[index] = { node, entries: [] };
      }
      renderParts(group, timeline.slice(index ? at : 0, next?.at), activity, running && !next, next ? undefined : status);
    });
  }

  function renderParts(list, timeline, activity, running, status) {
    timeline = chatTimeline(timeline);
    const fold = foldableToolChain(timeline, running, status);
    if (fold && !list.chain) {
      const node = element("details", "tool-chain");
      const summary = element("summary");
      const count = element("span", "tool-chain-count");
      const body = element("div", "reply-timeline tool-chain-body");
      summary.append(element("strong", "", t("chat.tool.chain")), count);
      node.append(summary, body);
      list.chain = { node, body, count };
    }
    const chain = fold && list.chain;
    let outer = null;
    let inner = null;
    if (chain) {
      chain.count.textContent = t(fold.count === 1 ? "chat.tool.chain.one" : "chat.tool.chain.count", { count: fold.count });
      placeTimelineNode(list.node, chain.node, outer);
      outer = chain.node;
    }
    timeline.forEach((part, index) => {
      let entry = list.entries[index];
      if (!entry || entry.kind !== part.kind) {
        for (const old of list.entries.splice(index)) old?.node.remove();
        if (part.kind === "tool") {
          const tool = activity[part.index];
          if (!tool) return;
          const card = createToolCard(tool.name === "update_plan" && part.index === activity.length - 1);
          const node = element("div", "tool-list");
          node.append(card.node);
          entry = { kind: part.kind, node, card };
        } else if (part.kind === "reasoning") {
          const node = element("details", "reasoning");
          const body = element("div", "answer reasoning-text");
          node.append(element("summary", "", t("chat.reasoning")), body);
          let rendered;
          const render = () => {
            if (!node.open || rendered === entry.text) return;
            rendered = entry.text;
            body.innerHTML = markdown.render(rendered, { reasoning: true });
          };
          entry = { kind: part.kind, node, text: "", render };
          node.addEventListener("toggle", render);
        } else {
          entry = { kind: part.kind, node: element("div", "answer") };
        }
        list.entries[index] = entry;
      }
      if (chain && index < fold.end) {
        placeTimelineNode(chain.body, entry.node, inner);
        inner = entry.node;
      } else {
        placeTimelineNode(list.node, entry.node, outer);
        outer = entry.node;
      }
      if (part.kind === "tool") entry.card.update(activity[part.index], running);
      else if (entry.text !== part.text) {
        entry.text = part.text;
        if (part.kind === "reasoning") entry.render();
        else formatAnswer(entry.node, part.text);
      }
    });
    for (const old of list.entries.splice(timeline.length)) old?.node.remove();
    if (!chain && list.chain) {
      list.chain.node.remove();
      delete list.chain;
    }
  }

  function renderImages(container, images, editable = false) {
    container.hidden = !images?.length;
    container.replaceChildren();
    (images ?? []).forEach((url, index) => {
      const item = element("div", "chat-image");
      const image = document.createElement("img");
      image.src = url;
      image.alt = t("chat.image.alt", { index: index + 1 });
      item.append(image);
      if (editable) {
        const remove = element("button", "image-remove", "×");
        remove.type = "button";
        remove.title = t("chat.image.remove", { index: index + 1 });
        remove.setAttribute("aria-label", remove.title);
        remove.disabled = state.busy;
        remove.addEventListener("click", () => {
          for (const button of container.querySelectorAll("button")) button.disabled = true;
          send("remove-image", { index });
        });
        item.append(remove);
      }
      container.append(item);
    });
  }

  function renderTurns() {
    const scroll = followScroll();
    const inspect = document.activeElement?.closest(".tool, .tool-chain, .reasoning") ? document.activeElement : undefined;
    const cards = [];
    const head = state.turns.at(-1)?.id;
    const ids = new Set(state.turns.map(turn => turn.id));
    for (const id of toolLists.keys()) if (!ids.has(id)) toolLists.delete(id);
    liveAnswers.clear();
    for (const turn of state.turns) {
      const card = element("article", "turn");
      const prompt = element("div", "prompt");
      const message = element("div", "text");
      let offset = 0;
      for (const match of referenceMatches(turn.question, turn.attachment?.references?.map(ref => ref.token))) {
        message.append(turn.question.slice(offset, match.index), referenceLink(match[0], turn.id));
        offset = match.index + match[0].length;
      }
      message.append(turn.question.slice(offset));
      prompt.append(message);
      if (turn.attachment?.images?.length) {
        const images = element("div", "chat-images");
        renderImages(images, turn.attachment.images);
        prompt.append(images);
      }
      if (turn.attachment?.label) {
        const details = element("details", "selection");
        details.append(element("summary", "", turn.attachment.label), element("pre", "code", turn.attachment.text));
        prompt.append(details);
      }
      if (!state.busy && !state.editing) {
        const actions = element("div", "prompt-actions");
        actions.append(turnAction(t("chat.msg.edit"), "pencil", "edit", turn, state.physicalHead),
          turnAction(t(turn.id === head ? "chat.msg.withdraw" : "chat.msg.rewind"), "rewind", "rewind", turn, state.physicalHead));
        prompt.append(actions);
      }
      const reply = element("div", "reply");
      const meta = element("div", "meta");
      meta.append(element("strong", "model-label", turn.modelLabel));
      const running = turn.status === "running" && turn.id === state.activeTurn;
      const status = {
        running: running ? t(turn.answer ? "chat.status.streaming" : "chat.status.waiting") : t("chat.status.interrupted"),
        cancelled: t("chat.status.cancelled"),
        failed: t("chat.status.failed"),
        interrupted: t("chat.status.interrupted"),
      }[turn.status];
      const statusLabel = element("span", "status", status);
      if (status) meta.append(statusLabel);
      if (turn.hasCalls && !running) {
        const calls = element("button", "subtle", t("chat.msg.calls"));
        calls.type = "button";
        calls.setAttribute("aria-label", t("chat.msg.calls.aria"));
        calls.addEventListener("click", () => send("model-calls", { id: turn.id }));
        meta.append(calls);
      }
      if (turn.answer && !running) {
        const copy = element("button", "subtle", t("chat.msg.copy"));
        copy.type = "button";
        copy.setAttribute("aria-label", t("chat.msg.copy.aria"));
        copy.addEventListener("click", () => send("copy", { id: turn.id }));
        meta.append(copy);
      }
      // The initial state can arrive before the first model request is recorded.
      const phases = turn.phases ?? (running && state.riper?.running ? [{ at: 0, phase: state.riper.phase }] : undefined);
      let list = toolLists.get(turn.id);
      if (!list || list.phases?.[0].phase !== phases?.[0].phase) {
        list = { node: element("div", "reply-timeline"), entries: [], groups: [] };
        toolLists.set(turn.id, list);
      }
      list.phases = phases;
      const activity = turn.activity ?? [];
      const timeline = turn.timeline ?? [...activity.map((_, index) => ({ kind: "tool", index })), { kind: "text", text: turn.answer }];
      renderTimeline(list, timeline, activity, running, turn.status);
      if (running) liveAnswers.set(turn.id, { list, statusLabel, activity });
      reply.append(meta, list.node);
      if (turn.error) reply.append(element("p", turn.status === "complete" ? "status" : "error", turn.error));
      card.append(prompt, reply);
      cards.push(card);
    }
    turns.replaceChildren(...cards);
    if (inspect?.isConnected) {
      const collapsed = inspect.closest(".tool-chain:not([open])");
      (collapsed?.firstElementChild ?? inspect).focus({ preventScroll: true });
    }
    scroll();
  }

  function renderTabs() {
    const signature = JSON.stringify([state.conversation, state.tabs]);
    if (signature === tabSignature) return;
    tabSignature = signature;
    const bar = get("chat-tabs");
    const items = state.tabs.map(tab => {
      const item = element("div", "chat-tab");
      const selected = tab.id === state.conversation;
      item.classList.toggle("selected", selected);
      const button = element("button", "tab-label", tab.title);
      button.type = "button";
      button.title = tab.questionId ? `${tab.title} · ${t("chat.ask.waiting")}` : tab.title;
      if (tab.questionId) {
        item.classList.add("waiting");
        button.setAttribute("aria-label", button.title);
      }
      button.setAttribute("aria-pressed", String(selected));
      button.addEventListener("click", () => send("select-tab", { id: tab.id }));
      const close = element("button", "tab-close", "×");
      close.type = "button";
      close.disabled = tab.busy;
      close.title = tab.busy ? t("chat.tab.closeBusy") : t("chat.tab.close", { title: tab.title });
      close.setAttribute("aria-label", close.title);
      close.addEventListener("click", () => send("close-tab", { id: tab.id }));
      item.append(button, close);
      return item;
    });
    bar.replaceChildren(...items);
    bar.querySelector(".selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    for (const id of Object.keys(drafts)) {
      const tab = state.tabs.find(tab => tab.id === id);
      if (!tab) delete drafts[id];
      else if (drafts[id].answer?.id !== tab.questionId) delete drafts[id].answer;
    }
    vscode.setState({ drafts });
  }

  function riperStatusDetail({ phase, running, waiting }, memory) {
    if (phase === "execute") {
      if (memory) return t("chat.riper.executionMemory");
      return t(running ? "chat.riper.executionRunning" : "chat.context.main");
    }
    if (running) return t("chat.riper.running");
    if (phase === "awaiting-plan") return t("chat.riper.waiting.plan");
    if (phase === "ready") return t("chat.riper.waiting.execute");
    if (waiting === "answer") return t("chat.riper.waiting.answer");
    if (waiting === "blockers") return t("chat.riper.waiting.blockers");
    return t("chat.riper.paused");
  }

  function renderRunStatus() {
    const { busy, riper, reviewingMemory } = state;
    const memory = !busy && reviewingMemory;
    const running = riper ? riper.running || (riper.phase === "execute" && memory) : busy || memory;
    let label = busy ? t("chat.status.agentRunning") : memory ? t("chat.status.memoryReview") : "";
    if (riper) {
      label = t("chat.riper.status", { phase: t(`chat.riper.phase.${riper.phase}`), detail: riperStatusDetail(riper, memory) });
    }
    if (state.pendingQuestion) label = "";
    const runStatus = get("agent-run-status");
    runStatus.classList.toggle("riper-status", Boolean(riper));
    runStatus.classList.toggle("running", Boolean(running));
    // One live region for both chat modes; repeated state snapshots need not be announced.
    if (runStatus.textContent !== label) {
      const scroll = followScroll();
      runStatus.textContent = label;
      scroll();
    }
  }

  function render(incoming) {
    const changed = state?.conversation !== incoming.conversation;
    const ask = incoming.pendingQuestion;
    const askChanged = state?.pendingQuestion?.id !== ask?.id;
    const modelChanged = state?.selected !== incoming.selected;
    const wasBusy = state?.busy;
    const wasEditing = state?.editing;
    const headChanged = state?.physicalHead !== incoming.physicalHead;
    const previousTurns = state?.turns;
    const { contextScope: scope, contextUsage: usage } = incoming;
    const previousScope = state?.contextScope;
    const scopedContext = state?.riper || incoming.riper || previousScope || scope;
    const contextChanged = state?.riper?.phase !== incoming.riper?.phase
      || previousScope?.phase !== scope?.phase || previousScope?.timing !== scope?.timing
      || (scopedContext && (wasBusy !== incoming.busy || state?.activeTurn !== incoming.activeTurn));
    state = incoming;
    trace?.update(state);
    renderRunStatus();
    if (changed || askChanged || wasEditing !== state.editing || state.busy) {
      pendingMention = undefined;
      question.readOnly = false;
    }
    renderTabs();
    if (changed) {
      draft = drafts[state.conversation] ?? {};
      notice.textContent = "";
      requestWorkspaceSkills();
    }
    if (changed || askChanged) {
      submittingAnswer = undefined;
      question.value = ask ? (draft.answer?.id === ask.id ? draft.answer.text : "")
        : state.editing ? draft.question ?? "" : draft.beforeEdit ?? draft.question ?? "";
      get("ask-user").hidden = !ask;
      get("ask-text").textContent = ask?.text ?? "";
      get("ask-text").scrollTop = 0;
      question.setAttribute("aria-label", t(ask ? "chat.ask.answer" : "chat.composer.message"));
      if (ask) question.setAttribute("aria-describedby", "ask-text");
      else question.removeAttribute("aria-describedby");
      closeSkillSuggestions();
    }
    if (!ask && typeof state.draft === "string") {
      if (state.editing && !wasEditing) draft.beforeEdit = question.value;
      question.value = state.draft;
      keepDraft();
      notice.textContent = "";
    } else if (!ask && (state.accepted || (!changed && wasEditing && !state.editing))) {
      question.value = draft.beforeEdit ?? "";
      delete draft.beforeEdit;
      keepDraft();
      notice.textContent = "";
    }
    const pending = ask ? [] : state.pendingReferences ?? [];
    const fresh = pending.filter(token => !draft.inserted?.includes(token));
    if (fresh.length) {
      question.focus();
      question.setRangeText(fresh.join(" "), question.selectionStart, question.selectionEnd, "end");
      keepDraft();
    }
    if (!ask) draft.inserted = pending;
    if (pending.length) {
      vscode.setState({ drafts });
      send("references-inserted", { tokens: pending });
    }
    if (changed || headChanged || (state.riper && contextChanged) || wasBusy !== state.busy || wasEditing !== state.editing || state.accepted
      || typeof state.draft === "string" || state.turns.length !== previousTurns?.length
      || state.turns.some((turn, index) => turn.id !== previousTurns[index]?.id || turn.status !== previousTurns[index].status)) renderTurns();
    if (changed) scroller.scrollTop = scroller.scrollHeight;
    const configured = state.models.length > 0;
    const selected = state.models.find(profile => profile.id === state.selected);
    get("model-label").textContent = selected?.label ?? t("chat.composer.modelChoose");
    model.title = selected?.label ?? "";
    model.setAttribute("aria-label", selected ? t("chat.composer.modelLabel", { label: selected.label }) : t("chat.composer.model"));
    const hasTurns = state.turns.length > 0;
    get("empty").hidden = configured || hasTurns;
    question.placeholder = t(ask ? "chat.ask.placeholder" : hasTurns ? "chat.composer.placeholderFollowUp" : "chat.composer.placeholder");
    get("earlier").hidden = !state.hasEarlier;
    get("earlier").disabled = state.busy;
    renderImages(get("draft-images"), state.images, true);
    attachment.hidden = !state.attachment;
    attachment.querySelector("span").textContent = state.attachment ?? "";
    get("editing").hidden = !state.editing;
    get("send").title = t(ask ? "chat.ask.send" : state.editing ? "chat.composer.resend" : "chat.composer.send");
    get("send").setAttribute("aria-label", t(ask ? "chat.ask.send" : state.editing ? "chat.composer.resendLabel" : "chat.composer.sendLabel"));
    for (const button of get("overflow").children) {
      button.setAttribute("aria-pressed", String(button.dataset.value === state.overflow));
      button.disabled = state.busy;
    }
    for (const id of ["options", "attach", "detach", "cancel-edit"]) get(id).disabled = state.busy;
    get("options").disabled ||= !state.title;
    get("history").disabled = !state.hasHistory;
    model.disabled = !configured || state.busy;
    if (model.disabled || changed) closeModelOptions();
    else if (!modelOptions.hidden) renderModelOptions();
    question.disabled = false;
    get("yolo-status").hidden = !state.autoApprove;
    if (question.disabled || changed || state.accepted || typeof state.draft === "string") closeSkillSuggestions();
    else renderSkillTokens();
    if (changed || (!state.selected && !state.riper)) showContext(false);
    contextToggle.hidden = !state.selected && !state.riper;
    if (changed || modelChanged || contextChanged || usage) {
      renderContext(usage, { scope, pending: true, reason: state.riper && !usage ? "not-recorded" : undefined });
    }
    requestContext();
    updateSendButton();
    get("stop").hidden = !state.busy;
    if ((ask && askChanged) || state.accepted || typeof state.draft === "string"
      || (wasBusy && !state.busy && !trace?.visible && !document.activeElement?.closest(".tool, .tool-chain, .reasoning"))) question.focus();
  }

  window.addEventListener("message", ({ data }) => {
    if (data.type === "chat-action" && !state?.pendingQuestion && state?.conversation === data.conversation && question.value === data.question) {
      question.value = "";
      keepDraft();
      closeSkillSuggestions();
    }
    if (data.type === "accepted-draft") {
      const previous = drafts[data.conversation];
      drafts[data.conversation] = { conversation: data.conversation, question: previous?.beforeEdit ?? "" };
      vscode.setState({ drafts });
    }
    if (data.type === "state") render(data);
    if (data.type === "conversation-title" && state) {
      const tab = state.tabs.find(item => item.id === data.conversation);
      if (tab) {
        tab.title = data.title;
        if (state.conversation === data.conversation) state.title = data.title;
        renderTabs();
      }
    }
    trace?.receive(data);
    if (data.type === "mention-options" && skillMenu?.marker === "@" && skillMenu.request === data.request) {
      skillMenu.items = data.items;
      updateSkillSuggestions();
    }
    if (data.type === "mention-resolved" && pendingMention?.request === data.request) {
      const { value, start, end } = pendingMention;
      pendingMention = undefined;
      question.readOnly = false;
      if (data.tokens?.length && value === question.value) {
        state.referenceTokens.push(...data.tokens);
        question.focus();
        question.setRangeText(data.tokens.join(" ") + " ", start, end, "end");
        keepDraft();
        renderSkillTokens();
        requestContext();
      }
      updateSendButton();
    }
    if (data.type === "workspace-skills" && data.request === skillRequest) {
      commandNames = new Set(data.commands.map(command => command.name));
      skillNames = new Set(data.skills.map(skill => skill.name));
      if (skillMenu?.marker !== "@" && data.request === skillMenu?.request) {
        skillMenu.skills = data.skills;
        skillMenu.commands = data.commands;
        updateSkillSuggestions();
      } else {
        renderSkillTokens();
      }
    }
    if (data.type === "pending-review") renderPendingFiles(data.files);
    if (data.type === "context" && (state?.busy
      ? data.turn && data.turn === state.activeTurn
      : data.request === contextRequest)) renderContext(data.usage, { scope: data.scope, reason: data.reason });
    if ((data.type === "text" || data.type === "activity") && liveAnswers.has(data.turn)) {
      const scroll = followScroll();
      const live = liveAnswers.get(data.turn);
      if (data.activity) live.activity = data.activity;
      live.statusLabel.textContent = data.type === "activity"
        ? t(live.activity.some(tool => tool.status === "running") ? "chat.status.tools" : "chat.status.waiting")
        : t(data.timeline.findLast(belongsInChat)?.kind === "reasoning" ? "chat.status.reasoning" : "chat.status.streaming");
      renderTimeline(live.list, data.timeline, live.activity, true);
      scroll();
    }
    if (data.type === "notice") {
      notice.textContent = data.text;
      notice.classList.toggle("status", Boolean(data.warning));
      updateSendButton();
    }
  });

  document.querySelector("form").addEventListener("submit", event => { event.preventDefault(); submit(); });
  get("pending-review-toggle").addEventListener("click", event => {
    const scroll = followScroll();
    const list = get("pending-review-files");
    list.hidden = !list.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!list.hidden));
    scroll();
  });
  get("keep-all").addEventListener("click", () => decideFiles(pendingFiles, false));
  get("undo-all").addEventListener("click", () => decideFiles(pendingFiles.filter(file => !file.conflict), true));
  const composer = document.querySelector("form");
  const uriTypes = ["application/vnd.code.uri-list", "text/uri-list", "resourceurls"];
  for (const type of ["dragenter", "dragover"]) {
    composer.addEventListener(type, event => {
      if (!Array.from(event.dataTransfer.types).some(item => uriTypes.includes(item.toLowerCase()) || item === "text/plain" || item === "Files")) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      composer.classList.add("drop-active");
    });
  }
  composer.addEventListener("dragleave", event => {
    if (!composer.contains(event.relatedTarget)) composer.classList.remove("drop-active");
  });
  composer.addEventListener("drop", event => {
    composer.classList.remove("drop-active");
    const transfer = event.dataTransfer;
    const list = transfer.getData(uriTypes[0]) || transfer.getData(uriTypes[1]);
    let ids = list.split(/\r?\n/).filter(line => line && !line.startsWith("#"));
    if (!ids.length && transfer.getData("resourceurls")) {
      try {
        const urls = JSON.parse(transfer.getData("resourceurls"));
        if (Array.isArray(urls)) ids = urls.filter(url => typeof url === "string");
      } catch { /* Fall back to the plain-text paths below. */ }
    }
    if (!ids.length) {
      const paths = transfer.getData("text/plain").split(/\r?\n/).filter(Boolean);
      if (!paths.length || !paths.every(path => /^(?:[a-z]:[\\/]|\/|\\\\|(?:file|vscode-remote):\/\/)/i.test(path))) {
        if (transfer.files.length || !paths.length) {
          event.preventDefault();
          event.stopPropagation();
          notice.textContent = t("chat.notice.dropNoPath");
        }
        return;
      }
      ids = paths;
    }
    event.preventDefault();
    event.stopPropagation();
    if (state?.busy || pendingMention) {
      notice.textContent = t("chat.notice.dropBusy");
      return;
    }
    question.focus();
    resolveReference({ kind: "drop", ids });
  });
  question.addEventListener("paste", async event => {
    const files = Array.from(event.clipboardData?.items ?? [])
      .filter(item => item.kind === "file" && item.type.startsWith("image/"))
      .map(item => item.getAsFile()).filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    if (!state || state.busy || readingImages) {
      notice.textContent = t("chat.notice.imageBusy");
      return;
    }
    if (files.some(file => !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)
      || !file.size || file.size > 5 * 1024 * 1024)) {
      notice.textContent = t("chat.notice.imageFormat");
      return;
    }
    const encodedSize = files.reduce((sum, file) => sum + 4 * Math.ceil(file.size / 3) + 32, 0);
    if ((state.images ?? []).reduce((sum, url) => sum + url.length, encodedSize) > 28_000_000) {
      notice.textContent = t("chat.notice.imageTooLarge");
      return;
    }
    const conversation = state.conversation;
    const editing = state.editing;
    readingImages = true;
    updateSendButton();
    try {
      const images = await Promise.all(files.map(file => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reader.onabort = () => reject(new Error(t("chat.notice.imageRead")));
        reader.readAsDataURL(file);
      })));
      if (state.conversation === conversation && state.editing === editing && !state.busy) {
        notice.textContent = "";
        send("add-images", { images });
      }
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      readingImages = false;
      updateSendButton();
    }
  });
  question.addEventListener("input", event => {
    keepDraft();
    requestContext(200);
    if (!event.isComposing) updateSkillSuggestions();
  });
  question.addEventListener("compositionstart", () => {
    composingQuestion = true;
    closeSkillSuggestions();
  });
  question.addEventListener("compositionend", () => {
    composingQuestion = false;
    updateSkillSuggestions();
  });
  question.addEventListener("blur", closeSkillSuggestions);
  question.addEventListener("scroll", syncQuestionFormat);
  window.addEventListener("resize", syncQuestionFormat);
  question.addEventListener("selectionchange", () => {
    if (!skillMenu) return;
    const mention = skillMention();
    if (mention?.start !== skillMenu.start) closeSkillSuggestions();
    else if (mention.query !== skillMenu.query) updateSkillSuggestions();
  });
  skillMatches.addEventListener("mousedown", event => {
    if (event.target.closest("[data-skill-index]")) event.preventDefault();
  });
  skillMatches.addEventListener("click", event => {
    const option = event.target.closest("[data-skill-index]");
    if (option) insertSkill(Number(option.dataset.skillIndex));
  });
  manageSkills.addEventListener("mousedown", event => event.preventDefault());
  manageSkills.addEventListener("click", openSkillsSettings);
  contextToggle.addEventListener("click", () => showContext(contextDetails.hidden));
  get("context-close").addEventListener("click", () => showContext(false, true));
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || contextDetails.hidden) return;
    if (event.target === contextToggle || contextDetails.contains(event.target)) {
      event.preventDefault();
      showContext(false, true);
    }
  });
  question.addEventListener("keydown", event => {
    // Chromium can report an IME confirmation as Enter even after composition ends.
    if (event.isComposing || event.keyCode === 229) return;
    if (!event.shiftKey && question.selectionStart === question.selectionEnd
      && (event.key === "Backspace" || event.key === "Delete")) {
      const cursor = question.selectionStart;
      const ref = referenceMatches(question.value, state?.referenceTokens).find(match =>
        event.key === "Backspace" ? cursor > match.index && cursor <= match.index + match[0].length
          : cursor >= match.index && cursor < match.index + match[0].length);
      if (ref) {
        question.setSelectionRange(ref.index, ref.index + ref[0].length);
      }
    }
    if (skillMenu && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const count = skillMenu.matches.length + (manageSkills.hidden ? 0 : 1);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeSkillSuggestions();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!count) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const start = skillMenu.selected < 0 && delta < 0 ? 0 : skillMenu.selected;
        highlightSkill((start + delta + count) % count, true);
        return;
      }
      if (skillMenu.marker === "@" && !skillMenu.items && event.key === "Enter") {
        event.preventDefault();
        return;
      }
      if (!(event.key === "Enter" && immediateCommand()) && skillMenu.selected >= 0 && (event.key === "Enter" || event.key === "Tab")) {
        event.preventDefault();
        if (!event.repeat) insertSkill(skillMenu.selected);
        return;
      }
    }
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!event.repeat) submit();
  });
  get("overflow").addEventListener("click", event => {
    const button = event.target.closest("button[data-value]");
    if (button && button.dataset.value !== state.overflow) send("overflow", { value: button.dataset.value });
  });
  for (const id of ["configure", "history", "new", "options", "attach", "detach", "stop", "earlier", "cancel-edit"]) {
    get(id).addEventListener("click", () => { notice.textContent = ""; send(id); });
  }
  get("setup").addEventListener("click", () => send("setup"));
  model.addEventListener("click", () => {
    if (modelOptions.hidden) openModelOptions();
    else closeModelOptions();
  });
  model.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    openModelOptions();
  });
  modelOptions.addEventListener("keydown", event => {
    const option = event.target;
    switch (event.key) {
      case "ArrowDown": focusModelOption(option.nextElementSibling ?? option); break;
      case "ArrowUp": focusModelOption(option.previousElementSibling ?? option); break;
      case "Home": focusModelOption(modelOptions.firstElementChild); break;
      case "End": focusModelOption(modelOptions.lastElementChild); break;
      case "Escape":
        closeModelOptions(true);
        event.stopPropagation();
        break;
      default: searchModelOptions(event); return;
    }
    event.preventDefault();
  });
  modelOptions.addEventListener("click", event => {
    const option = event.target.closest(".model-option");
    if (!option) return;
    closeModelOptions(true);
    if (option.value !== state.selected) send("model", { id: option.value });
  });
  modelPicker.addEventListener("focusout", event => {
    if (!modelPicker.contains(event.relatedTarget)) closeModelOptions();
  });
  document.addEventListener("pointerdown", event => {
    if (!modelPicker.contains(event.target)) closeModelOptions();
  });
  send("ready");
})();
