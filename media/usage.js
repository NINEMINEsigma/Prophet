"use strict";

const UsageView = (() => {
  const ns = "http://www.w3.org/2000/svg";
  const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
  const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const count = value => value?.toLocaleString() ?? "—";
  const duration = value => value >= 1000 ? `${seconds.format(value / 1000)} s` : `${count(value)} ms`;

  function svgNode(parent, type, attributes = {}, text) {
    const node = document.createElementNS(ns, type);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (text !== undefined) node.textContent = text;
    parent?.append(node);
    return node;
  }

  function axisUnit(maximum, partitions) {
    const estimate = Math.max(1, maximum / partitions);
    const power = 10 ** Math.floor(Math.log10(estimate));
    return [1, 2, 5, 10].find(multiplier => multiplier * power >= estimate) * power;
  }

  function chart(description, height) {
    return svgNode(undefined, "svg", { class: "usage-plot", viewBox: `0 0 380 ${height}`, role: "img", "aria-label": description });
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function totals(rows) {
    let requests = 0;
    let completed = 0;
    let tokens;
    for (const row of rows) {
      requests += row.requests;
      completed += row.completed;
      for (const value of [row.input, row.output]) {
        if (value != null) tokens = (tokens ?? 0) + value;
      }
    }
    return { requests, completed, tokens };
  }

  // Lieflat Charts F5, Tick Rows. The tick interval expands with the recorded request count.
  function requestsChart(groups, labels, unit) {
    const ordered = [...groups].sort((a, b) => b.requests - a.requests);
    const columns = Math.ceil((ordered[0]?.requests ?? 0) / unit);
    const step = Math.min(9, 218 / Math.max(1, columns));
    const left = 76;
    const svg = chart(ordered.map(group => `${labels[group.kind]} ${count(group.requests)} 次请求`).join("，"), 182);
    for (const [index, group] of ordered.entries()) {
      const y = 18 + (index + 0.5) * 144 / ordered.length;
      const name = labels[group.kind] ?? group.kind;
      const row = svgNode(svg, "g");
      svgNode(row, "title", {}, `${name} · ${count(group.requests)} 次请求`);
      svgNode(row, "text", { x: 2, y: y + 1, class: "usage-axis-label" }, name);
      svgNode(row, "line", { x1: left, y1: y + 7, x2: 294, y2: y + 7, class: "usage-rail" });
      for (let tick = 0; tick < Math.ceil(group.requests / unit); tick++) {
        const x = left + (tick + 0.5) * step;
        const portion = Math.min(1, (group.requests - tick * unit) / unit);
        svgNode(row, "line", { x1: x, x2: x, y1: y + 7, y2: y + 7 - 15 * portion, class: "usage-ink" });
      }
      svgNode(row, "text", { x: 374, y: y + 1, class: "usage-value", "text-anchor": "end" }, count(group.requests));
    }
    return svg;
  }

  // Lieflat Charts F7, Stacked Rungs. A boundary may divide a rung between input and output.
  function tokensChart(groups, labels, unit) {
    const baseline = 147;
    const maximum = Math.max(0, ...groups.map(group => (group.input ?? 0) + (group.output ?? 0)));
    const pitch = Math.min(8, 113 / Math.max(1, Math.ceil(maximum / unit)));
    const caption = groups.map(group => `${labels[group.kind] ?? group.kind} · 输入 ${count(group.input)} · 输出 ${count(group.output)}`).join("，");
    const svg = chart(caption, 182);
    svgNode(svg, "line", { x1: 8, y1: baseline + 6, x2: 372, y2: baseline + 6, class: "usage-rail" });
    for (const [index, group] of groups.entries()) {
      const x = 12 + (index + 0.5) * 356 / groups.length;
      const name = labels[group.kind] ?? group.kind;
      const total = (group.input ?? 0) + (group.output ?? 0);
      const column = svgNode(svg, "g");
      svgNode(column, "title", {}, `${name} · 输入 ${count(group.input)} · 输出 ${count(group.output)} Token`);
      let start = 0;
      for (const [className, value] of [["usage-ink", group.input], ["usage-muted-ink", group.output]]) {
        if (!value) continue;
        const end = start + value;
        for (let rung = Math.floor(start / unit); rung < Math.ceil(end / unit); rung++) {
          const floor = rung * unit;
          const from = Math.max(start - floor, 0) / unit;
          const to = Math.min(end - floor, unit) / unit;
          const y = baseline - rung * pitch;
          svgNode(column, "line", { x1: x - 18 + 36 * from, x2: x - 18 + 36 * to, y1: y, y2: y, class: className });
        }
        start = end;
      }
      const totalText = group.input == null && group.output == null ? "—" : compact.format(total);
      svgNode(column, "text", { x, y: baseline - Math.max(0, Math.ceil(total / unit) - 1) * pitch - 12,
        class: "usage-value", "text-anchor": "middle" }, totalText);
      svgNode(column, "text", { x, y: 173, class: "usage-axis-label", "text-anchor": "middle" }, name);
    }
    return svg;
  }

  // Lieflat Charts L15, Ballot Tally. Each feature has its own 0–100% rail.
  function completionChart(rows, labels) {
    const values = rows.map(row => ({
      name: labels[row.kind] ?? row.kind, requests: row.requests, completed: row.completed,
      rate: row.requests ? row.completed / row.requests : undefined,
    }));
    const height = Math.max(108, values.length * 44 + 20);
    const svg = chart(values.map(({ name, rate }) => `${name} ${rate === undefined ? "暂无完成率" : percent.format(rate)}`).join("，"), height);
    for (const [index, value] of values.entries()) {
      const y = 10 + (index + 0.5) * (height - 20) / values.length;
      const group = svgNode(svg, "g");
      svgNode(group, "title", {}, `${value.name} · ${count(value.completed)} / ${count(value.requests)} 次请求完成`);
      svgNode(group, "text", { x: 3, y: y - 2, class: "usage-axis-label" }, value.name);
      const track = [];
      const filled = [];
      for (let tick = 0; tick < 100; tick++) {
        const x = 77 + (tick + 0.5) * 2.32;
        const coverage = Math.min(1, (value.rate ?? 0) * 100 - tick);
        track.push(`M${x} ${y + 7}v-5`);
        if (coverage > 0) filled.push(`M${x} ${y + 7}v${-15 * coverage}`);
      }
      svgNode(group, "path", { d: track.join(" "), class: "usage-rail" });
      if (filled.length) svgNode(group, "path", { d: filled.join(" "), class: "usage-completion-ink" });
      svgNode(group, "text", { x: 376, y: y + 1, class: "usage-value", "text-anchor": "end" },
        value.rate === undefined ? "—" : percent.format(value.rate));
    }
    return svg;
  }

  // Lieflat Charts F1, Rung Bars. All model sections share one duration scale.
  function latencyChart(rows, labels, maximum, unit) {
    const baseline = 144;
    const step = Math.min(8, 108 / Math.max(1, Math.ceil(maximum / unit)));
    const summary = rows.map(row => `${labels[row.kind] ?? row.kind} · ${row.avgDuration == null ? "缺少耗时" : duration(row.avgDuration)}`);
    const svg = chart(summary.join("，"), 178);
    svgNode(svg, "line", { x1: 9, y1: baseline + 5, x2: 371, y2: baseline + 5, class: "usage-rail" });
    for (const [index, row] of rows.entries()) {
      const x = 12 + (index + 0.5) * 356 / rows.length;
      const name = labels[row.kind] ?? row.kind;
      const steps = Math.ceil((row.avgDuration ?? 0) / unit);
      const group = svgNode(svg, "g");
      svgNode(group, "title", {}, `${name} · ${row.avgDuration == null ? "暂无耗时记录" : `${count(row.avgDuration)} ms`}`);
      for (let rung = 0; rung < steps; rung++) {
        const y = baseline - rung * step;
        const width = 36 * Math.min(1, (row.avgDuration - rung * unit) / unit);
        svgNode(group, "line", { x1: x - width / 2, x2: x + width / 2, y1: y, y2: y, class: "usage-ink" });
      }
      svgNode(group, "text", { x, y: baseline - Math.max(0, steps - 1) * step - 11, class: "usage-value", "text-anchor": "middle" },
        row.avgDuration == null ? "—" : duration(row.avgDuration));
      svgNode(group, "text", { x, y: 170, class: "usage-axis-label", "text-anchor": "middle" }, name);
    }
    return svg;
  }

  function detailFigure(title, subtitle, graphic) {
    const figure = element("figure", undefined, "usage-chart");
    const caption = element("figcaption");
    caption.append(element("h3", title));
    if (subtitle) caption.append(element("p", subtitle));
    if (graphic.classList.contains("usage-plot")) graphic.classList.add("usage-revealed");
    figure.append(caption, graphic, element("p", "来源 · Prophet 本地用量", "usage-source"));
    return figure;
  }

  return class UsageView {
    constructor(page, labels) {
      this.labels = labels;
      this.get = id => page.querySelector(`#${id}`);
      this.model = this.get("usage-model");
      this.options = this.get("usage-model-options");
      this.selected = "";
      this.expanded = new Set();
      this.model.addEventListener("click", () => {
        if (this.options.hidden) this.openPicker();
        else this.closePicker();
      });
      this.model.addEventListener("keydown", event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        this.openPicker();
      });
      this.options.addEventListener("keydown", event => this.navigateOptions(event));
      this.options.addEventListener("click", event => {
        const option = event.target.closest('[role="option"]');
        if (!option) return;
        this.selected = option.value;
        this.syncPicker();
        this.closePicker(true);
        this.render();
      });
      const picker = this.model.parentElement;
      picker.addEventListener("focusout", event => {
        if (!picker.contains(event.relatedTarget)) this.closePicker();
      });
      document.addEventListener("pointerdown", event => {
        if (!picker.contains(event.target)) this.closePicker();
      });
      this.observer = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting) continue;
          target.firstElementChild?.classList.add("usage-revealed");
          this.observer.unobserve(target);
        }
      });
    }

    update(rows) {
      this.rows = rows;
      this.models = new Map();
      for (const row of rows) {
        if (!this.models.has(row.modelLabel)) this.models.set(row.modelLabel, []);
        this.models.get(row.modelLabel).push(row);
      }
      if (!this.models.has(this.selected)) this.selected = "";
      this.closePicker(this.options.contains(document.activeElement));
      this.options.replaceChildren(...["", ...this.models.keys()].map(model => {
        const option = element("button", model || "全部模型", "usage-option");
        option.type = "button";
        option.tabIndex = -1;
        option.value = model;
        option.setAttribute("role", "option");
        return option;
      }));
      this.syncPicker();
      this.get("usage-filter").hidden = this.models.size < 2;
      this.get("usage-empty").hidden = Boolean(rows.length);
      this.get("usage-report").hidden = !rows.length;
      if (rows.length) this.render();
    }

    syncPicker() {
      this.get("usage-model-label").textContent = this.selected || "全部模型";
      for (const option of this.options.children) option.setAttribute("aria-selected", String(option.value === this.selected));
    }

    openPicker() {
      if (!this.options.firstElementChild) return;
      this.options.hidden = false;
      this.model.setAttribute("aria-expanded", "true");
      (this.options.querySelector('[aria-selected="true"]') ?? this.options.firstElementChild).focus();
    }

    closePicker(restoreFocus = false) {
      if (this.options.hidden) return;
      if (restoreFocus) this.model.focus({ preventScroll: true });
      this.options.hidden = true;
      this.model.setAttribute("aria-expanded", "false");
    }

    navigateOptions(event) {
      const current = event.target;
      switch (event.key) {
        case "ArrowDown": current.nextElementSibling?.focus(); break;
        case "ArrowUp": current.previousElementSibling?.focus(); break;
        case "Home": this.options.firstElementChild?.focus(); break;
        case "End": this.options.lastElementChild?.focus(); break;
        case "Escape": this.closePicker(true); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    }

    render() {
      const rows = this.selected ? this.models.get(this.selected) : this.rows;
      const byKind = new Map();
      for (const row of rows) {
        const group = byKind.get(row.kind) ?? { kind: row.kind, requests: 0 };
        group.requests += row.requests;
        for (const key of ["input", "output"]) {
          if (row[key] == null) continue;
          group[key] = (group[key] ?? 0) + row[key];
        }
        byKind.set(row.kind, group);
      }
      const groups = [...byKind.values()];
      const { requests, completed, tokens } = totals(rows);
      this.get("usage-requests").textContent = count(requests);
      this.get("usage-completion").textContent = requests ? percent.format(completed / requests) : "—";
      this.get("usage-completed").textContent = `${count(completed)} 次请求完成`;
      this.get("usage-tokens").textContent = count(tokens);
      const requestUnit = axisUnit(Math.max(0, ...groups.map(group => group.requests)), 42);
      const tokenUnit = axisUnit(Math.max(0, ...groups.map(group => (group.input ?? 0) + (group.output ?? 0))), 25);
      this.get("usage-request-unit").textContent = `每刻代表 ${count(requestUnit)} 次请求${requestUnit > 1 ? " · 余量按比例" : ""}`;
      this.get("usage-token-unit").textContent = `每档 ${count(tokenUnit)} Token`;
      this.showChart("usage-request-chart", requestsChart(groups, this.labels, requestUnit));
      if (tokens === undefined) {
        const empty = document.createElement("p");
        empty.className = "usage-chart-empty";
        empty.textContent = "当前筛选范围内尚无已报告的 Token。";
        this.get("usage-token-unit").textContent = "";
        this.showChart("usage-token-chart", empty);
      } else {
        this.showChart("usage-token-chart", tokensChart(groups, this.labels, tokenUnit));
      }
      this.renderDetails();
    }

    showChart(id, content) {
      const host = this.get(id);
      this.observer.unobserve(host);
      host.replaceChildren(content);
      this.observer.observe(host);
    }

    renderDetails() {
      const models = this.selected ? [[this.selected, this.models.get(this.selected)]] : this.models;
      const maxDuration = this.rows.reduce((max, row) => Math.max(max, row.avgDuration ?? 0), 0);
      const durationUnit = axisUnit(maxDuration, 22);
      const details = [];
      for (const [name, rows] of models) {
        const section = element("details", undefined, "usage-model-detail");
        const summary = element("summary");
        const { requests, completed, tokens } = totals(rows);
        const facts = element("span", undefined, "usage-model-metrics");
        facts.append(element("span", `${count(requests)} 次请求`),
          element("span", requests ? `${percent.format(completed / requests)} 完成` : "暂无完成率"),
          element("span", tokens == null ? "暂无 Token 用量" : `${count(tokens)} Token`));
        summary.append(element("strong", name), facts);
        const body = element("div", undefined, "usage-model-body");
        const charts = element("div", undefined, "usage-charts usage-model-charts");
        const precise = element("details", undefined, "usage-precise-details");
        precise.append(element("summary", "查看精确数值"), this.detailTable(name, rows));
        body.append(charts, precise);
        section.append(summary, body);
        const populateCharts = () => {
          if (charts.firstElementChild) return;
          const hasDuration = rows.some(row => row.avgDuration != null);
          charts.append(
            detailFigure("各功能的完成率", "每刻代表 1 个百分点 · 完成请求 ÷ 已记录请求", completionChart(rows, this.labels)),
            detailFigure("各功能的平均耗时", hasDuration ? `每档 ${duration(durationUnit)} · 所有模型使用同一刻度` : "",
              hasDuration ? latencyChart(rows, this.labels, maxDuration, durationUnit)
                : element("p", "当前模型的请求尚未记录耗时。", "usage-chart-empty")),
          );
        };
        section.open = Boolean(this.selected) || this.models.size === 1 || this.expanded.has(name);
        if (section.open) populateCharts();
        section.addEventListener("toggle", () => {
          if (section.open) populateCharts();
          if (this.selected || !section.isConnected) return;
          if (section.open) this.expanded.add(name);
          else this.expanded.delete(name);
        });
        details.push(section);
      }
      this.get("usage-model-details").replaceChildren(...details);
    }

    detailTable(model, rows) {
      const content = this.get("usage-detail-table").content.cloneNode(true);
      content.querySelector("table").setAttribute("aria-label", `${model} 按功能汇总的用量`);
      const body = content.querySelector("tbody");
      for (const row of rows) {
        const entry = document.createElement("tr");
        const values = [this.labels[row.kind] ?? row.kind, count(row.requests), count(row.completed),
          count(row.input), count(row.output), count(row.cached), count(row.cacheWrite),
          row.avgDuration == null ? "—" : `${count(row.avgDuration)} ms`];
        for (const value of values) entry.insertCell().textContent = value;
        body.append(entry);
      }
      return content;
    }
  };
})();
