(() => {
  "use strict";

  window.createProphetChatTrace = (get, t, send) => {
    const panel = get("trace-scroller");
    const list = get("trace-steps");
    const stats = get("trace-stats");
    const status = get("trace-status");
    const retry = get("trace-retry");
    const earlier = get("trace-earlier");
    const entries = new Map();
    const retiredKeys = new Set();
    const rows = new Map();
    const pendingCalls = new Map();
    const numbers = new Intl.NumberFormat();
    let state;
    let selected;
    let rendered;
    let frame;

    const detail = element("section", "trace-detail");
    detail.id = "trace-detail";
    detail.hidden = true;
    const heading = element("h3", "trace-detail-title", t("chat.trace.detail"));
    heading.id = "trace-detail-heading";
    heading.tabIndex = -1;
    detail.setAttribute("aria-labelledby", heading.id);
    const detailBody = element("div", "trace-content");
    const header = element("header", "trace-detail-header");
    const navigation = element("div", "trace-detail-actions");
    const previous = button("icon", "↑", t("chat.trace.previous"));
    const next = button("icon", "↓", t("chat.trace.next"));
    const close = button("icon", "×", t("chat.trace.closeDetail"));
    for (const control of [previous, next, close]) control.title = control.getAttribute("aria-label");
    navigation.append(previous, next, close);
    header.append(heading, navigation);
    detail.append(header, detailBody);
    list.after(detail);
    list.setAttribute("aria-label", t("chat.trace.steps"));
    const counts = {};
    for (const kind of ["steps", "requests", "tools"]) {
      const stat = element("span", "trace-stat");
      counts[kind] = element("strong");
      stat.append(counts[kind], element("span", "", t(`chat.trace.count.${kind}`)));
      stats.append(stat);
    }

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function button(className, text, label = text) {
      const node = element("button", className, text);
      node.type = "button";
      node.setAttribute("aria-label", label);
      return node;
    }

    function setText(node, text) {
      if (node.textContent !== text) node.textContent = text;
    }

    function schedule() {
      if (frame === undefined && !panel.hidden && state) frame = requestAnimationFrame(render);
    }

    // Anchor to a row, not to the total height: older records may arrive out of
    // order, while unrelated output is also growing below the viewport.
    function readerAnchor() {
      const bounds = panel.getBoundingClientRect();
      const nodes = list.children;
      let low = 0;
      let high = nodes.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (nodes[mid].getBoundingClientRect().bottom <= bounds.top) low = mid + 1;
        else high = mid;
      }
      const node = nodes[low];
      const top = node?.getBoundingClientRect().top;
      if (node && top < bounds.bottom) return { node, top };
    }

    function render() {
      frame = undefined;
      if (panel.hidden || !state) return;
      const anchor = readerAnchor();
      for (const key of retiredKeys) removeRow(key);
      retiredKeys.clear();
      let loading = false;
      let failed = false;
      for (const { id } of state.turns) {
        const entry = entries.get(id);
        if (entry.needRecord && !entry.pending) {
          entry.pending = entry.status;
          entry.pendingActive = state.activeTurn;
          entry.needRecord = false;
          send("trace-turn", { id });
        }
        loading ||= !entry.record && Boolean(entry.pending);
        failed ||= entry.failed;
      }

      // Each cached turn owns a contiguous range of siblings, not a DOM group.
      // Work back from the next range so prepending never reparents later rows.
      let before = null;
      let requests = 0;
      let tools = 0;
      for (let i = state.turns.length - 1; i >= 0; i--) {
        const entry = entries.get(state.turns[i].id);
        if (entry.redraw && entry.record) {
          reconcile(entry, before);
          entry.redraw = false;
        }
        if (entry.items.length) before = rows.get(entry.items[0].key).node;
        requests += entry.requests;
        tools += entry.tools;
      }
      for (const [kind, count] of Object.entries({ steps: rows.size, requests, tools })) {
        setText(counts[kind], numbers.format(count));
      }
      stats.hidden = list.hidden = !rows.size;
      earlier.hidden = !state.hasEarlier;
      earlier.disabled = state.busy;
      get("trace-empty").hidden = Boolean(state.turns.length);
      retry.hidden = !failed;
      const note = failed ? t("chat.trace.unavailable") : loading ? t("chat.trace.loadingTurn") : "";
      setText(status, note);
      status.hidden = !note;
      renderDetail();
      if (anchor?.node.parentElement === list) {
        const delta = anchor.node.getBoundingClientRect().top - anchor.top;
        if (delta) panel.scrollTop += delta;
      }
    }

    function preview(text) {
      return text?.slice(0, 300).trim().replace(/\s+/gu, " ");
    }

    function pretty(text) {
      if (text === undefined) return undefined;
      try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
    }

    function section(parent, title, content, isTruncated, raw = false, formatJson = false) {
      if (content === undefined) return;
      if (title) {
        const heading = element("h4", "trace-label", title);
        if (isTruncated) heading.append(element("span", "trace-meta", t("settings.calls.captureLimit")));
        parent.append(heading);
      }
      const block = element("pre", raw ? "code trace-raw" : "code", formatJson ? pretty(content) : content);
      if (raw) block.tabIndex = 0;
      if (title) block.setAttribute("aria-label", title);
      parent.append(block);
    }

    function sameDetail(a, b) {
      return a === b || (a.key === b.key && a.description === b.description
        && a.call?.id === b.call?.id && a.call?.detailed === b.call?.detailed
        && a.call?.hasPayload === b.call?.hasPayload && a.sections?.length === b.sections?.length
        && (a.sections ?? []).every((part, i) => part.length === b.sections[i].length
          && part.every((value, j) => value === b.sections[i][j])));
    }

    function renderDetail() {
      const row = selected;
      if (!row) return;
      previous.disabled = !row.node.previousElementSibling;
      next.disabled = !row.node.nextElementSibling;
      const { description, sections, call } = row.item;
      if (call?.detailed && call.hasPayload !== false && !row.payload && !pendingCalls.has(call.id)) {
        pendingCalls.set(call.id, row);
        send("trace-call", { id: call.id });
      }
      if (rendered && rendered.payload === row.payload && sameDetail(rendered.item, row.item)) return;
      rendered = { item: row.item, payload: row.payload };
      detailBody.replaceChildren();
      if (description) detailBody.append(element("p", "trace-note", description));
      for (const part of sections ?? []) section(detailBody, ...part);
      if (!call) return;
      if (!call.detailed) {
        detailBody.append(element("p", "trace-note", t("settings.calls.needDetailed")));
      } else if (call.hasPayload === false) {
        detailBody.append(element("p", "trace-note", t("settings.calls.noContent")));
      } else if (!row.payload) {
        detailBody.append(element("p", "trace-note", t("chat.trace.loading")));
      } else {
        const payload = row.payload;
        if (payload.request === undefined && payload.response === undefined) {
          detailBody.append(element("p", "trace-note", t("settings.calls.noContent")));
        }
        section(detailBody, t("settings.calls.body"), payload.request, payload.requestTruncated, true, true);
        section(detailBody, t("settings.calls.tab.response"), payload.response, payload.responseTruncated, true);
      }
    }

    function selectStep(row) {
      if (selected) {
        selected.button.setAttribute("aria-expanded", "false");
        selected.button.removeAttribute("aria-controls");
      }
      selected = row;
      detail.hidden = !row;
      rendered = undefined;
      if (row) {
        row.button.setAttribute("aria-expanded", "true");
        row.button.setAttribute("aria-controls", detail.id);
        row.node.append(detail);
        renderDetail();
      } else {
        list.after(detail);
        detailBody.replaceChildren();
      }
    }

    function closeDetail() {
      const row = selected;
      selectStep(undefined);
      row?.button.focus();
    }

    function navigateDetail(node) {
      const row = rows.get(node?.firstElementChild.dataset.key);
      if (!row) return;
      selectStep(row);
      heading.focus();
    }

    function createRow(key) {
      const node = element("li", "trace-step");
      const rowButton = button("trace-row", "", "");
      rowButton.dataset.key = key;
      const content = element("span", "trace-row-content");
      const caption = element("span", "trace-row-caption");
      const category = element("span", "trace-row-category");
      const title = element("span", "trace-title");
      const meta = element("span", "trace-meta");
      const flag = element("span", "trace-row-flag");
      const glyph = element("span", "trace-row-glyph");
      glyph.setAttribute("aria-hidden", "true");
      caption.append(category, title, flag);
      content.append(caption, meta);
      rowButton.append(glyph, content);
      rowButton.setAttribute("aria-expanded", "false");
      node.append(rowButton);
      return { node, button: rowButton, category, title, meta, flag };
    }

    function removeRow(key) {
      const row = rows.get(key);
      if (row === selected) selectStep(undefined);
      row.node.remove();
      rows.delete(key);
    }

    function updateRow(row, item) {
      const prior = row.item;
      if (prior?.call?.id !== item.call?.id || prior?.call?.hasPayload !== item.call?.hasPayload) row.payload = undefined;
      row.item = item;
      const flag = item.flags?.join(" · ") ?? "";
      if (prior && prior.kind === item.kind && prior.title === item.title && prior.meta === item.meta
        && prior.branch === item.branch && prior.status === item.status && prior.unplaced === item.unplaced && row.flag.textContent === flag) return;
      const category = ["text", "reasoning", "notice"].includes(item.kind) ? "output" : item.kind;
      row.node.toggleAttribute("data-memory-branch", Boolean(item.branch));
      row.node.toggleAttribute("data-branch-start", item.branch === "start");
      setText(row.category, t(`chat.trace.category.${category}`));
      setText(row.title, item.title);
      setText(row.meta, item.meta ?? "");
      row.meta.hidden = !item.meta;
      setText(row.flag, flag);
      row.flag.hidden = !flag;
      row.node.dataset.category = category;
      row.node.dataset.status = item.status ?? "";
      row.node.toggleAttribute("data-unplaced", Boolean(item.unplaced));
      row.button.toggleAttribute("data-context", Boolean(flag) && !item.unplaced);
      const label = [row.category.textContent, item.title, item.meta, flag].filter(Boolean).join(" · ");
      row.button.title = label;
      row.button.setAttribute("aria-label", label);
    }

    function reconcile(entry, before) {
      const items = recordItems(entry);
      for (const item of items) item.key = JSON.stringify([entry.id, item.key]);
      for (const branch of entry.record.memoryBranches ?? []) {
        const status = branch.status === "running" && branch.id !== state.activeTurn ? "interrupted" : branch.status;
        const child = { record: branch.record, model: branch.modelLabel, status };
        const events = branch.record ? recordItems(child, branch) : archivedItems(child, branch);
        events.forEach((item, index) => {
          item.key = JSON.stringify([entry.id, branch.id, item.key]);
          item.branch = index === 0 ? "start" : "continued";
          items.push(item);
        });
      }
      const keys = new Set(items.map(item => item.key));
      for (const item of entry.items) if (!keys.has(item.key)) removeRow(item.key);
      entry.items = items;
      entry.requests = entry.tools = 0;
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        let row = rows.get(item.key);
        if (!row) {
          row = createRow(item.key);
          rows.set(item.key, row);
        }
        updateRow(row, item);
        if (!row.node.parentElement || row.node.nextElementSibling !== before) list.insertBefore(row.node, before);
        before = row.node;
        if (item.kind === "request") entry.requests++;
        if (item.execution) entry.tools++;
      }
    }

    function requestItem(request, call, running, reusedInput = false) {
      const round = request?.round ?? call.round;
      const label = t(request?.purpose === "summary" ? "chat.trace.summaryRequest" : "chat.trace.request", { round });
      const status = call?.status ?? (running ? "running" : "interrupted");
      const statusLabel = t(call ? `settings.calls.status.${status}` : `chat.trace.status.${status}`);
      const meta = [request?.subagent, call?.modelLabel, statusLabel,
        call && t("chat.trace.duration", { ms: numbers.format(call.duration) })].filter(Boolean).join(" · ");
      const descriptions = [];
      const flags = [];
      if (request?.context) {
        const { context, historyMessages, continuationMessages, summarizedMessages, summary } = request;
        descriptions.push(t("chat.trace.contextMessages", { history: historyMessages, continuation: continuationMessages }));
        if (summary) {
          flags.push(t(`chat.trace.flag.${summary}`));
          descriptions.push(t(`chat.trace.summary.${summary}`, { count: summarizedMessages }));
        }
        if (context.omittedTurns) {
          flags.push(t("chat.trace.flag.omitted", { count: context.omittedTurns }));
          descriptions.push(t("chat.trace.contextOmitted", { count: context.omittedTurns }));
        }
        descriptions.push(t("chat.trace.contextTokens", {
          system: numbers.format(context.system), tools: numbers.format(context.tools), messages: numbers.format(context.conversation),
        }));
      }
      if (reusedInput) descriptions.push(t("chat.trace.reusedInput"));
      const sections = call?.error ? [[t("settings.calls.field.error"), call.error]] : [];
      return { key: `call-${round}`, kind: "request", title: label, meta, status, call, flags, description: descriptions.join("\n"), sections };
    }

    function inputItem(key, kind, title, content, description, change) {
      return {
        key, kind, title, meta: [description, preview(content)].filter(Boolean).join(" · "),
        flags: change ? [t(`chat.trace.flag.${change}`)] : undefined,
        description: change === "removed" ? t("chat.trace.inputRemoved") : description,
        sections: content ? [[undefined, content]] : [],
      };
    }

    function addContexts(items, prefix, injections, description) {
      const counts = new Map();
      for (const { source, content, change } of injections ?? []) {
        const index = counts.get(source) ?? 0;
        counts.set(source, index + 1);
        items.push(inputItem(`${prefix}-context-${source}-${index}`, "context", t(`chat.trace.source.${source}`), content, description, change));
      }
    }

    // Text messages can be newer than the last checkpoint; a trace-turn reply
    // can also be newer than the last streamed chunk. The live timeline only appends.
    function latestTimeline(saved, live) {
      if (!live) return saved;
      if (!saved || saved.length < live.length) return live;
      if (saved.length > live.length) return saved;
      return (saved.at(-1)?.text?.length ?? 0) > (live.at(-1)?.text?.length ?? 0) ? saved : live;
    }

    function questionItem(entry, branch) {
      const { record, model, status } = entry;
      const imageNote = record?.imageCount ? t("chat.trace.images", { count: record.imageCount }) : undefined;
      const item = inputItem("user", branch ? "context" : "user", t(branch ? "chat.trace.memory.request" : "chat.trace.source.user"),
        record?.question ?? branch.request, imageNote);
      item.status = status;
      item.meta = [branch ? t("chat.trace.memory.title") : t("chat.trace.session.turn", { sequence: record.sequence }), model,
        status !== "complete" && t(`chat.trace.status.${status}`), branch && branch.status !== "running" && t(`chat.trace.memory.${branch.outcome}`), item.meta].filter(Boolean).join(" · ");
      return item;
    }

    // Older archives have wire messages, not a model/execution timeline. A tool
    // request in an assistant message does not establish that the tool ran.
    function archivedItems(entry, branch) {
      const question = questionItem(entry, branch);
      question.flags = [t("chat.trace.memory.partial")];
      const items = [question];
      let savedText = false;
      for (const [index, message] of (branch.messages ?? []).entries()) {
        const { role, content, name, calls } = message;
        if (role === "assistant") {
          if (content) {
            savedText = true;
            items.push(inputItem(`message-${index}`, "text", t("chat.trace.assistant"), content));
          }
          for (const [i, call] of (calls ?? []).entries()) {
            items.push(inputItem(`message-${index}-call-${i}`, "tool", t("chat.trace.memory.savedCall"), call.arguments, call.name));
          }
        } else {
          items.push(inputItem(`message-${index}`, role, t(`chat.trace.memory.${role}`), content, name));
        }
      }
      if (!savedText && branch.answer) items.push(inputItem("answer", "text", t("chat.trace.assistant"), branch.answer));
      if (branch.error) items.push(inputItem("notice", "notice", t("chat.trace.notice"), branch.error));
      return items;
    }

    function recordItems(entry, branch) {
      const record = entry.record;
      const running = record.status === "running" && entry.status === "running";
      const recordedTimeline = latestTimeline(record.timeline, running && entry.liveTimeline);
      const activity = running && entry.liveActivity?.length >= record.activity.length ? entry.liveActivity : record.activity;
      const timeline = recordedTimeline ?? [
        ...activity.map((_, index) => ({ kind: "tool", index })),
        ...(record.answer ? [{ kind: "text", text: record.answer }] : []),
      ];
      const calls = new Map(record.calls.map(call => [call.round, call]));
      const items = (record.changes ?? []).map(({ source, content, kind }) => ({
        key: `assembly-${source}`, kind: source === "system" ? "system" : "context",
        title: t(`chat.trace.source.${source}`), flags: [t(`chat.trace.session.${kind}`)],
        description: t("chat.trace.session.snapshots"),
        sections: content == null ? [] : [[t("chat.trace.session.content"), content, false, true]],
      }));
      items.push(questionItem(entry, branch));
      addContexts(items, "turn", record.inputContext);
      if (record.inputContext === undefined && record.input !== undefined && record.input !== record.question) {
        items.push(inputItem("legacy-input", "context", t("chat.trace.source.legacy"), record.input, t("chat.trace.legacyInput")));
      }
      let cursor = 0;
      for (let index = 0; index <= timeline.length; index++) {
        while (cursor < record.requests.length && record.requests[cursor].at <= index) {
          const request = record.requests[cursor++];
          const prefix = `call-${request.round}`;
          if (request.inputSystem) {
            const title = t(request.purpose === "summary" ? "chat.trace.source.summarySystem" : "chat.trace.source.system");
            items.push(inputItem(`${prefix}-system`, "system", title, request.inputSystem, request.subagent));
          }
          if (request.inputUser !== undefined) {
            items.push(inputItem(`${prefix}-user`, "user", t("chat.trace.source.subagentTask"), request.inputUser, request.subagent));
          }
          addContexts(items, prefix, request.injected, request.subagent);
          items.push(requestItem(request, calls.get(request.round), running,
            record.reusedInput && request.purpose === "reply" && !request.subagent));
          calls.delete(request.round);
        }
        const part = timeline[index];
        if (!part) continue;
        if (part.kind === "tool") {
          const tool = activity[part.index];
          if (!tool) continue;
          const status = tool.status !== "running" || running ? tool.status : "interrupted";
          items.push({ key: `tool-${part.index}`, kind: "tool", execution: true, title: tool.name, status,
            meta: [t(`chat.tool.status.${status}`), preview(tool.title)].filter(Boolean).join(" · "),
            sections: [
              [t("chat.tool.request"), tool.request?.arguments, false, false, true],
              [t("chat.tool.output"), tool.output],
            ] });
        } else {
          const title = t(part.kind === "reasoning" ? "chat.reasoning" : "chat.trace.assistant");
          const unplaced = !recordedTimeline && activity.length > 0;
          items.push({ key: `part-${index}`, kind: part.kind, title, meta: preview(part.text),
            unplaced, flags: unplaced ? [t("chat.trace.flag.unplaced")] : undefined, sections: [[undefined, part.text]] });
        }
      }
      for (const call of [...calls.values()].sort((a, b) => a.round - b.round)) {
        const item = requestItem(undefined, call, false);
        item.unplaced = true;
        item.flags = [t("chat.trace.flag.unplaced")];
        item.description = t("chat.trace.legacyCall");
        items.push(item);
      }
      if (record.error) items.push({
        key: "notice", kind: "notice", title: t("chat.trace.notice"), meta: preview(record.error),
        status: record.status, sections: [[undefined, record.error]],
      });
      return items;
    }

    function changeView(visible) {
      get("scroller").hidden = visible;
      panel.hidden = !visible;
      get("trace-settings").hidden = !visible;
      get("view-chat").setAttribute("aria-pressed", String(!visible));
      get("view-trace").setAttribute("aria-pressed", String(visible));
      schedule();
    }

    function update(incoming) {
      if (state?.conversation !== incoming.conversation) {
        if (selected) selectStep(undefined);
        entries.clear();
        retiredKeys.clear();
        pendingCalls.clear();
        rows.clear();
        list.replaceChildren();
        panel.scrollTop = 0;
      }
      const departed = state?.conversation === incoming.conversation && state.activeTurn !== incoming.activeTurn
        ? state.activeTurn : undefined;
      state = incoming;
      const ids = new Set();
      for (const turn of state.turns) {
        ids.add(turn.id);
        let entry = entries.get(turn.id);
        if (!entry) {
          entry = { id: turn.id, items: [], requests: 0, tools: 0 };
          entries.set(turn.id, entry);
        }
        const status = turn.status === "running" && turn.id !== state.activeTurn ? "interrupted" : turn.status;
        if (entry.status !== status) {
          entry.status = status;
          entry.needRecord = true;
          entry.liveActivity = entry.liveTimeline = undefined;
        }
        // A review finishes without changing its parent turn's own status.
        if (departed && (entry.review === departed || entry.record?.memoryBranches?.some(
          branch => branch.id === departed && branch.status === "running"))) {
          entry.needRecord = true;
          entry.review = undefined;
        }
        entry.model = turn.modelLabel;
      }
      for (const [id, entry] of entries) {
        if (!ids.has(id)) {
          entries.delete(id);
          for (const item of entry.items) retiredKeys.add(item.key);
        }
      }
      schedule();
    }

    function receive(data) {
      if (!state || (data.conversation !== undefined && data.conversation !== state.conversation)) return;
      if (data.type === "activity" || data.type === "text") {
        // These messages may omit the conversation; only the active persistent ID is valid.
        const entry = entries.get(data.turn);
        if (entry?.status !== "running" || data.turn !== state.activeTurn) return;
        if (data.timeline) entry.liveTimeline = data.timeline;
        if (data.activity) entry.liveActivity = data.activity;
        entry.redraw = true;
        if (data.type === "activity" || !data.timeline) entry.needRecord = true;
        schedule();
        return;
      }
      if (data.conversation !== state.conversation) return;
      if (data.type === "trace-update") {
        const entry = entries.get(data.turn);
        if (!entry) return;
        if (state.activeTurn && !entries.has(state.activeTurn)) entry.review = state.activeTurn;
        entry.needRecord = true;
      } else if (data.type === "trace-turn") {
        const entry = entries.get(data.id);
        if (!entry?.pending) return;
        // A terminal state may have arrived while the running checkpoint was in flight.
        if (entry.pending === entry.status) {
          entry.failed = !data.record;
          if (data.record) {
            entry.record = data.record;
            entry.redraw = true;
            const review = data.record.memoryBranches?.find(branch => branch.id === entry.pendingActive);
            if (review && review.status !== "running") entry.review = undefined;
            if (review?.status === "running" && entry.pendingActive !== state.activeTurn) entry.needRecord = true;
          }
        }
        entry.pending = undefined;
      } else if (data.type === "trace-call") {
        const row = pendingCalls.get(data.id);
        if (!row) return;
        pendingCalls.delete(data.id);
        if (rows.get(row.item.key) === row && row.item.call?.id === data.id) row.payload = data.record?.payload ?? {};
      } else return;
      schedule();
    }

    list.addEventListener("click", event => {
      const control = event.target.closest(".trace-row");
      const row = rows.get(control?.dataset.key);
      if (!row) return;
      if (row === selected) closeDetail();
      else {
        selectStep(row);
        heading.scrollIntoView({ block: "nearest" });
      }
    });
    list.addEventListener("keydown", event => {
      if (!event.target.matches(".trace-row")) return;
      const node = event.target.parentElement;
      const targets = { ArrowUp: node.previousElementSibling, ArrowDown: node.nextElementSibling,
        Home: list.firstElementChild, End: list.lastElementChild };
      if (!Object.hasOwn(targets, event.key)) return;
      event.preventDefault();
      targets[event.key]?.firstElementChild.focus();
    });
    previous.addEventListener("click", () => navigateDetail(selected?.node.previousElementSibling));
    next.addEventListener("click", () => navigateDetail(selected?.node.nextElementSibling));
    close.addEventListener("click", closeDetail);
    detail.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeDetail();
      }
    });
    retry.addEventListener("click", () => {
      panel.focus({ preventScroll: true });
      for (const entry of entries.values()) {
        if (!entry.failed) continue;
        entry.failed = false;
        entry.needRecord = true;
      }
      schedule();
    });
    get("view-chat").addEventListener("click", () => changeView(false));
    get("view-trace").addEventListener("click", () => changeView(true));
    earlier.addEventListener("click", () => send("earlier"));
    get("trace-settings").addEventListener("click", () => send("trace-settings"));

    return { get visible() { return !panel.hidden; }, update, receive };
  };
})();
