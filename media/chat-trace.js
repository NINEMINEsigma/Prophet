(() => {
  "use strict";

  window.createProphetChatTrace = (get, t, send) => {
    const panel = get("trace-scroller");
    const list = get("trace-turns");
    const entries = new Map();
    const numbers = new Intl.NumberFormat();
    let state;
    let openedLatest;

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

    function createTurn(id) {
      const node = element("details", "trace-turn");
      const title = element("span", "trace-title");
      const note = element("span", "trace-meta");
      const body = element("div", "trace-turn-body");
      const summary = element("summary");
      const summaryText = element("span", "trace-turn-summary");
      summaryText.append(title, note);
      summary.append(summaryText);
      node.append(summary, body);

      const stats = element("div", "trace-stats");
      const steps = element("ol", "trace-steps");
      steps.setAttribute("aria-label", t("chat.trace.steps"));
      const detail = element("section", "trace-detail");
      detail.id = `trace-detail-${id}`;
      detail.hidden = true;
      detail.setAttribute("aria-label", t("chat.trace.detail"));
      const heading = element("h3", "trace-detail-title", t("chat.trace.detail"));
      heading.tabIndex = -1;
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

      const status = element("p", "trace-note trace-turn-note", t("chat.trace.loadingTurn"));
      status.setAttribute("role", "status");
      stats.hidden = steps.hidden = true;
      body.append(status, stats, steps, detail);
      const entry = { id, node, title, note, statusNote: status, stats, steps, detail,
        heading, detailBody, previous, next, rows: new Map(), items: [] };
      node.addEventListener("toggle", () => {
        if (node.open && (!entry.loaded || entry.status === "running")) refresh(entry);
      });
      previous.addEventListener("click", () => navigateDetail(entry, -1));
      next.addEventListener("click", () => navigateDetail(entry, 1));
      close.addEventListener("click", () => closeDetail(entry));
      detail.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          event.stopPropagation();
          closeDetail(entry);
        }
      });
      steps.addEventListener("keydown", event => navigateSteps(entry, event));
      return entry;
    }

    function place(parent, node, index) {
      const next = parent.children[index];
      if (next !== node) parent.insertBefore(node, next ?? null);
    }

    function refresh(entry) {
      if (panel.hidden || !entry?.node.open) return;
      if (entry.pending) {
        entry.dirty = true;
        return;
      }
      entry.pending = true;
      send("trace-turn", { id: entry.id });
    }

    function renderTurns() {
      if (!state || panel.hidden) return;
      const turns = [...state.turns].reverse();
      const ids = new Set(turns.map(turn => turn.id));
      for (const [id, entry] of entries) {
        if (ids.has(id)) continue;
        entry.node.remove();
        entries.delete(id);
      }
      get("trace-empty").hidden = turns.length > 0;
      get("trace-earlier").hidden = !state.hasEarlier;
      get("trace-earlier").disabled = state.busy;
      turns.forEach((turn, index) => {
        let entry = entries.get(turn.id);
        if (!entry) {
          entry = createTurn(turn.id);
          entries.set(turn.id, entry);
        }
        entry.title.textContent = preview(turn.question) || t("chat.trace.attachments");
        const status = turn.status === "running" && turn.id !== state.activeTurn ? "interrupted" : turn.status;
        entry.note.textContent = [turn.modelLabel, status !== "complete" && t(`chat.trace.status.${status}`)].filter(Boolean).join(" · ");
        place(list, entry.node, index);
        if (index === 0 && openedLatest !== turn.id) {
          openedLatest = turn.id;
          entry.node.open = true;
        }
        if (!entry.loaded || entry.status !== status) refresh(entry);
        entry.status = status;
      });
    }

    function preview(text) {
      return text?.slice(0, 300).trim().replace(/\s+/gu, " ");
    }

    function pretty(text) {
      if (text === undefined) return undefined;
      try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
    }

    function section(parent, title, content, isTruncated, raw = false) {
      if (content === undefined) return;
      if (title) {
        const heading = element("h4", "trace-label", title);
        if (isTruncated) heading.append(element("span", "trace-meta", t("settings.calls.captureLimit")));
        parent.append(heading);
      }
      const block = element("pre", raw ? "code trace-raw" : "code", content);
      if (raw) block.tabIndex = 0;
      if (title) block.setAttribute("aria-label", title);
      parent.append(block);
    }

    function renderDetail(entry) {
      const row = entry.rows.get(entry.selected);
      entry.detail.hidden = !row;
      if (!row) {
        entry.rendered = undefined;
        entry.detailBody.replaceChildren();
        return;
      }
      if (entry.detail.parentElement !== row.node) row.node.append(entry.detail);
      const index = entry.items.indexOf(row.item);
      entry.previous.disabled = index <= 0;
      entry.next.disabled = index === entry.items.length - 1;
      const signature = JSON.stringify(row.item);
      if (entry.rendered?.signature === signature && entry.rendered.payload === row.payload) return;
      entry.rendered = { signature, payload: row.payload };
      const { description, sections, call } = row.item;
      const body = entry.detailBody;
      body.replaceChildren();
      if (description) body.append(element("p", "trace-note", description));
      for (const item of sections ?? []) section(body, ...item);
      if (!call) return;
      if (!call.detailed) {
        body.append(element("p", "trace-note", t("settings.calls.needDetailed")));
      } else if (!row.payload) {
        body.append(element("p", "trace-note", t("chat.trace.loading")));
        if (!row.loading) {
          row.loading = true;
          send("trace-call", { id: call.id });
        }
      } else {
        const payload = row.payload;
        if (payload.request === undefined && payload.response === undefined) {
          body.append(element("p", "trace-note", t("settings.calls.noContent")));
        }
        section(body, t("settings.calls.body"), pretty(payload.request), payload.requestTruncated, true);
        section(body, t("settings.calls.tab.response"), payload.response, payload.responseTruncated, true);
      }
    }

    function updateSelection(entry) {
      for (const [key, row] of entry.rows) {
        const open = entry.selected === key;
        row.button.setAttribute("aria-expanded", String(open));
        if (open) row.button.setAttribute("aria-controls", entry.detail.id);
        else row.button.removeAttribute("aria-controls");
      }
    }

    function selectStep(entry, key) {
      entry.selected = key;
      renderDetail(entry);
      updateSelection(entry);
    }

    function closeDetail(entry) {
      const row = entry.rows.get(entry.selected);
      entry.selected = undefined;
      renderDetail(entry);
      updateSelection(entry);
      row?.button.focus();
    }

    function navigateDetail(entry, offset) {
      const index = entry.items.findIndex(item => item.key === entry.selected);
      const item = entry.items[index + offset];
      if (!item) return;
      selectStep(entry, item.key);
      entry.heading.focus();
    }

    function navigateSteps(entry, event) {
      if (!event.target.matches(".trace-row")) return;
      const current = entry.items.findIndex(item => item.key === event.target.dataset.key);
      const indexes = { ArrowUp: current - 1, ArrowDown: current + 1, Home: 0, End: entry.items.length - 1 };
      if (!Object.hasOwn(indexes, event.key)) return;
      event.preventDefault();
      const item = entry.items[indexes[event.key]];
      if (item) entry.rows.get(item.key).button.focus();
    }

    function createRow(entry, key) {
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
      rowButton.addEventListener("click", () => {
        if (entry.selected === key) closeDetail(entry);
        else {
          selectStep(entry, key);
          entry.heading.scrollIntoView({ block: "nearest" });
        }
      });
      node.append(rowButton);
      return { node, button: rowButton, category, title, meta, flag };
    }

    function renderOverview(entry, items) {
      entry.items = items;
      entry.stats.hidden = entry.steps.hidden = items.length === 0;
      const keys = new Set(items.map(item => item.key));
      for (const [key, row] of entry.rows) {
        if (keys.has(key)) continue;
        row.node.remove();
        entry.rows.delete(key);
      }
      if (!keys.has(entry.selected)) entry.selected = undefined;
      items.forEach((item, index) => {
        let row = entry.rows.get(item.key);
        if (!row) {
          row = createRow(entry, item.key);
          entry.rows.set(item.key, row);
        }
        row.item = item;
        const category = ["text", "reasoning", "notice"].includes(item.kind) ? "output" : item.kind;
        const flag = item.flags?.join(" · ") ?? "";
        row.category.textContent = t(`chat.trace.category.${category}`);
        row.title.textContent = item.title;
        row.meta.textContent = item.meta ?? "";
        row.meta.hidden = !item.meta;
        row.flag.textContent = flag;
        row.flag.hidden = !flag;
        row.node.dataset.category = category;
        row.node.dataset.status = item.status ?? "";
        row.node.toggleAttribute("data-unplaced", Boolean(item.unplaced));
        row.button.toggleAttribute("data-context", Boolean(flag) && !item.unplaced);
        const label = [row.category.textContent, item.title, item.meta, flag].filter(Boolean).join(" · ");
        row.button.title = label;
        row.button.setAttribute("aria-label", label);
        place(entry.steps, row.node, index);
      });
      const counts = {
        steps: items.length, requests: items.filter(item => item.kind === "request").length,
        tools: items.filter(item => item.kind === "tool").length,
      };
      entry.stats.replaceChildren(...Object.entries(counts).map(([kind, count]) => {
        const stat = element("span", "trace-stat");
        stat.append(element("strong", "", numbers.format(count)), element("span", "", t(`chat.trace.count.${kind}`)));
        return stat;
      }));
      renderDetail(entry);
      updateSelection(entry);
    }

    function requestItem(request, call, running) {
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
      const sections = call?.error ? [[t("settings.calls.field.error"), call.error]] : [];
      return { key: `call-${round}`, kind: "request", title: label, meta, status, call, flags, description: descriptions.join("\n"), sections };
    }

    function inputItem(key, kind, title, content, description) {
      return {
        key, kind, title, meta: [description, preview(content)].filter(Boolean).join(" · "),
        description, sections: content ? [[undefined, content]] : [],
      };
    }

    function addContexts(items, prefix, injections, description) {
      injections?.forEach(({ source, content }, index) => {
        items.push(inputItem(`${prefix}-context-${index}`, "context", t(`chat.trace.source.${source}`), content, description));
      });
    }

    function renderRecord(entry, record) {
      entry.loaded = true;
      if (!record) {
        renderOverview(entry, []);
        entry.statusNote.hidden = false;
        entry.statusNote.textContent = t("chat.trace.unavailable");
        return;
      }
      const items = [];
      const timeline = record.timeline ?? [
        ...record.activity.map((_, index) => ({ kind: "tool", index })),
        ...(record.answer ? [{ kind: "text", text: record.answer }] : []),
      ];
      const calls = new Map(record.calls.map(call => [call.round, call]));
      const running = record.status === "running" && state.activeTurn === entry.id;
      if (record.inputSystem) {
        items.push(inputItem("system", "system", t("chat.trace.source.system"), record.inputSystem));
      }
      const imageNote = record.imageCount ? t("chat.trace.images", { count: record.imageCount }) : undefined;
      items.push(inputItem("user", "user", t("chat.trace.source.user"), record.question, imageNote));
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
          items.push(requestItem(request, calls.get(request.round), running));
          calls.delete(request.round);
        }
        const part = timeline[index];
        if (!part) continue;
        if (part.kind === "tool") {
          const tool = record.activity[part.index];
          if (!tool) continue;
          const status = tool.status !== "running" || running ? tool.status : "interrupted";
          items.push({ key: `tool-${part.index}`, kind: "tool", title: tool.name, status,
            meta: [t(`chat.tool.status.${status}`), preview(tool.title)].filter(Boolean).join(" · "),
            sections: [
              [t("chat.tool.request"), tool.request && pretty(tool.request.arguments)],
              [t("chat.tool.output"), tool.output],
            ] });
        } else {
          const title = t(part.kind === "reasoning" ? "chat.reasoning" : "chat.trace.assistant");
          const unplaced = !record.timeline && record.activity.length > 0;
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
      if (!items.length) entry.statusNote.textContent = t("chat.trace.noSteps");
      entry.statusNote.hidden = items.length > 0;
      renderOverview(entry, items);
    }

    function changeView(visible) {
      get("scroller").hidden = visible;
      panel.hidden = !visible;
      get("trace-settings").hidden = !visible;
      get("view-chat").setAttribute("aria-pressed", String(!visible));
      get("view-trace").setAttribute("aria-pressed", String(visible));
      renderTurns();
      if (visible) for (const entry of entries.values()) {
        if (entry.status === "running") refresh(entry);
      }
    }

    get("view-chat").addEventListener("click", () => changeView(false));
    get("view-trace").addEventListener("click", () => changeView(true));
    get("trace-earlier").addEventListener("click", () => send("earlier"));
    get("trace-settings").addEventListener("click", () => send("trace-settings"));

    return {
      get visible() { return !panel.hidden; },
      update(next) {
        if (state?.conversation !== next.conversation) {
          entries.clear();
          openedLatest = undefined;
          list.replaceChildren();
          panel.scrollTop = 0;
        }
        state = next;
        renderTurns();
      },
      receive(data) {
        if (data.type === "activity") {
          refresh(entries.get(data.turn));
          return;
        }
        if (!state || data.conversation !== state.conversation) return;
        if (data.type === "trace-update") refresh(entries.get(data.turn));
        if (data.type === "trace-turn") {
          const entry = entries.get(data.id);
          if (!entry) return;
          entry.pending = false;
          renderRecord(entry, data.record);
          if (entry.dirty) {
            entry.dirty = false;
            refresh(entry);
          }
        }
        if (data.type === "trace-call") {
          for (const entry of entries.values()) {
            const row = [...entry.rows.values()].find(item => item.item.call?.id === data.id);
            if (!row) continue;
            row.loading = false;
            row.payload = data.record?.payload ?? {};
            renderDetail(entry);
            break;
          }
        }
      },
    };
  };
})();
