(() => {
  "use strict";

  // Prophet-owned listboxes. Native <select> menus and <datalist> suggestions are
  // drawn by the browser, ignore the VS Code theme and cannot be styled, so every
  // Prophet dropdown renders its own popup with the same keyboard behaviour.

  let active;
  let suppress;
  let counter = 0;

  function host(trigger) {
    return trigger.closest("dialog[open]") ?? document.body;
  }

  function closeActive(restoreFocus = false) {
    if (!active) return false;
    const current = active;
    active = undefined;
    current.popup.hidden = true;
    current.trigger.setAttribute("aria-expanded", "false");
    current.trigger.removeAttribute("aria-activedescendant");
    if (restoreFocus) current.trigger.focus({ preventScroll: true });
    return true;
  }

  function place(popup, trigger) {
    const rect = trigger.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      closeActive();
      return;
    }
    const parent = popup.parentElement;
    const base = parent === document.body
      ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
      : parent.getBoundingClientRect();
    const width = Math.max(rect.width, 160);
    const left = Math.max(base.left + 8, Math.min(rect.left, base.right - width - 8));
    const room = base.bottom - rect.bottom;
    const above = rect.top - base.top;
    const below = room >= 140 || room >= above;
    popup.style.width = width + "px";
    popup.style.maxHeight = Math.max(88, Math.min(260, (below ? room : above) - 16)) + "px";
    const top = below ? rect.bottom + 4 : Math.max(base.top + 8, rect.top - 4 - popup.offsetHeight);
    popup.style.bottom = "auto";
    popup.style.left = left + "px";
    popup.style.top = top + "px";
    // The containing block of a fixed popup is not always the viewport: a contained
    // dialog or an ancestor transform shifts it. Measure once and correct.
    const actual = popup.getBoundingClientRect();
    const dx = left - actual.left;
    const dy = top - actual.top;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      popup.style.left = left + dx + "px";
      popup.style.top = top + dy + "px";
    }
  }

  function openPopup(trigger, popup) {
    closeActive();
    const parent = host(trigger);
    if (popup.parentElement !== parent) parent.append(popup);
    popup.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    active = { popup, trigger };
    place(popup, trigger);
  }

  function reveal(popup, item) {
    if (!item) return;
    if (item.offsetTop < popup.scrollTop) popup.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > popup.scrollTop + popup.clientHeight) {
      popup.scrollTop = item.offsetTop + item.offsetHeight - popup.clientHeight;
    }
  }

  function navigate(event, popup, close) {
    const options = Array.from(popup.children);
    const index = options.indexOf(document.activeElement);
    switch (event.key) {
      case "ArrowDown": (options[index + 1] ?? options[0])?.focus(); break;
      case "ArrowUp": (options[index - 1] ?? options.at(-1))?.focus(); break;
      case "Home": options[0]?.focus(); break;
      case "End": options.at(-1)?.focus(); break;
      case "Tab": close(); return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function optionItem(text, value, selected) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "prophet-option";
    item.tabIndex = -1;
    item.dataset.value = value;
    item.textContent = text;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(selected));
    return item;
  }

  function listbox() {
    const popup = document.createElement("div");
    popup.className = "prophet-listbox";
    popup.setAttribute("role", "listbox");
    popup.hidden = true;
    popup.id = "prophet-listbox-" + ++counter;
    return popup;
  }

  // Replaces the native menu of a <select>. The element stays in the DOM as the
  // value store, so form reads, change listeners and option updates keep working.
  function upgrade(select) {
    if (select.dataset.prophetSelect) return;
    select.dataset.prophetSelect = "true";
    const popup = listbox();
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "prophet-select" + (select.className ? " " + select.className : "");
    if (select.id) trigger.dataset.prophetFor = select.id;
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-controls", popup.id);
    const label = document.createElement("span");
    label.className = "prophet-select-label";
    trigger.append(label);
    for (const name of ["data-i18n-aria", "data-i18n-title", "aria-label", "aria-describedby", "title"]) {
      const value = select.getAttribute(name);
      if (!value) continue;
      trigger.setAttribute(name, value);
      select.removeAttribute(name);
    }
    select.classList.add("prophet-select-native");
    select.setAttribute("aria-hidden", "true");
    select.tabIndex = -1;
    select.before(trigger);

    const proto = Object.getPrototypeOf(select);
    for (const prop of ["value", "selectedIndex"]) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
      if (!descriptor?.get || !descriptor.set) continue;
      Object.defineProperty(select, prop, {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(value) { descriptor.set.call(this, value); sync(); },
      });
    }

    function rebuild() {
      popup.replaceChildren(...Array.from(select.options).map(option => {
        const item = optionItem(option.textContent ?? "", option.value, option.value === select.value);
        item.disabled = option.disabled;
        return item;
      }));
    }

    function sync() {
      const selected = select.selectedOptions[0] ?? select.options[0];
      label.textContent = (selected?.textContent ?? "").trim();
      trigger.hidden = select.hidden;
      trigger.disabled = select.disabled;
      if (active?.trigger === trigger) {
        rebuild();
        place(popup, trigger);
      }
    }

    function commit(value) {
      if (select.value !== value) {
        select.value = value;
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      closeActive(true);
    }

    function open() {
      if (trigger.disabled) return;
      rebuild();
      openPopup(trigger, popup);
      const current = popup.querySelector('[aria-selected="true"]') ?? popup.firstElementChild;
      current?.focus();
      reveal(popup, current);
    }

    trigger.addEventListener("click", () => {
      if (suppress === trigger) {
        suppress = undefined;
        return;
      }
      if (active?.trigger === trigger) closeActive();
      else open();
    });
    trigger.addEventListener("keydown", event => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      open();
      if (event.key === "ArrowUp" || event.key === "End") popup.lastElementChild?.focus();
      else if (event.key === "Home") popup.firstElementChild?.focus();
    });
    popup.addEventListener("keydown", event => navigate(event, popup, () => closeActive()));
    popup.addEventListener("click", event => {
      const item = event.target.closest(".prophet-option");
      if (item && !item.disabled) commit(item.dataset.value);
    });

    const observer = new MutationObserver(sync);
    observer.observe(select, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ["disabled", "hidden", "selected", "value", "label"],
    });
    const form = select.form;
    const reset = () => setTimeout(sync, 0);
    form?.addEventListener("reset", reset);
    sync();
    // Dynamic lists dispose the dropdown before removing its backing select.
    return () => {
      if (active?.trigger === trigger) closeActive();
      if (suppress === trigger) suppress = undefined;
      observer.disconnect();
      form?.removeEventListener("reset", reset);
      popup.remove();
      trigger.remove();
    };
  }

  // Replaces the native <datalist> menu of a text input with a themed listbox that
  // always lists every fetched model, so the count matches the status message.
  function combobox(input) {
    const popup = listbox();
    input.removeAttribute("list");
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", popup.id);
    let items = [];
    let internal = false;
    let wasOpen = false;

    function show() {
      popup.replaceChildren(...items.map(text => optionItem(text, text, text === input.value)));
      if (!items.length) {
        closeActive();
        return;
      }
      openPopup(input, popup);
      reveal(popup, popup.querySelector('[aria-selected="true"]'));
    }

    function move(delta) {
      const options = Array.from(popup.children);
      if (!options.length) return;
      const current = options.findIndex(item => item.classList.contains("is-active"));
      const next = current < 0
        ? (delta > 0 ? 0 : options.length - 1)
        : (current + delta + options.length) % options.length;
      for (const [index, item] of options.entries()) {
        item.classList.toggle("is-active", index === next);
        if (index !== next) {
          item.removeAttribute("id");
          continue;
        }
        item.id = popup.id + "-active";
        input.setAttribute("aria-activedescendant", item.id);
        reveal(popup, item);
      }
    }

    function pick(value) {
      internal = true;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      internal = false;
      closeActive();
      input.focus({ preventScroll: true });
    }

    input.addEventListener("pointerdown", () => { wasOpen = active?.trigger === input; });
    input.addEventListener("focus", () => {
      if (suppress === input || active?.trigger === input || !items.length) return;
      show();
    });
    input.addEventListener("click", () => {
      if (suppress === input) {
        suppress = undefined;
        return;
      }
      if (wasOpen) {
        closeActive();
        return;
      }
      if (items.length && active?.trigger !== input) show();
    });
    input.addEventListener("input", () => {
      if (internal) return;
      if (items.length) show();
      else closeActive();
    });
    input.addEventListener("keydown", event => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (active?.trigger !== input) show();
        move(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Enter" && active?.trigger === input) {
        const item = popup.querySelector(".is-active");
        if (!item) return;
        event.preventDefault();
        pick(item.dataset.value);
      }
    });
    popup.addEventListener("click", event => {
      const item = event.target.closest(".prophet-option");
      if (item) pick(item.dataset.value);
    });

    return {
      set(list) {
        items = [...new Set(list.map(item => String(item)))];
        if (document.activeElement === input) show();
      },
      clear() {
        items = [];
        closeActive();
      },
    };
  }

  document.addEventListener("pointerdown", event => {
    suppress = undefined;
    if (!active) return;
    if (active.popup.contains(event.target) || active.trigger.contains(event.target)) return;
    // Hiding the popup can move the hit target of this same press onto the trigger,
    // so remember it and refuse to reopen on the click that follows.
    suppress = active.trigger;
    closeActive();
  }, true);
  document.addEventListener("keydown", () => { suppress = undefined; }, true);
  document.addEventListener("keydown", event => {
    if (!active || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeActive(true);
  }, true);
  document.addEventListener("scroll", () => {
    if (active) place(active.popup, active.trigger);
  }, { capture: true, passive: true });
  window.addEventListener("resize", () => {
    if (active) place(active.popup, active.trigger);
  });

  function init() {
    for (const select of document.querySelectorAll("select")) upgrade(select);
  }

  if (document.body) init();
  else document.addEventListener("DOMContentLoaded", init, { once: true });

  window.ProphetDropdown = {
    upgrade,
    combobox,
    close() { return closeActive(true); },
    isOpen() { return Boolean(active); },
  };
})();
