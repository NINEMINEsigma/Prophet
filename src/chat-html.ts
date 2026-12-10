import type * as vscode from "vscode";
import { language, t } from "./i18n";

// Every icon is drawn on the same 16px grid so the toolbar and the menus stay visually aligned.
function glyph(shape: string) {
  return `<svg class="glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shape}</svg>`;
}

const icons = {
  plus: glyph('<path d="M8 3v10M3 8h10"/>'),
  clock: glyph('<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/>'),
  dots: glyph('<path d="M3 8h.01M8 8h.01M13 8h.01" stroke-width="2"/>'),
  close: glyph('<path d="m4.5 4.5 7 7m0-7-7 7"/>'),
  sliders: glyph('<path d="M2.5 4h3m4 0h4M2.5 8h7m4 0h0M2.5 12h1m4 0h6"/><circle cx="7.5" cy="4" r="2"/><circle cx="11.5" cy="8" r="2"/><circle cx="5.5" cy="12" r="2"/>'),
  clip: glyph('<path d="m6 9 4.6-4.6a1.75 1.75 0 0 1 2.5 2.5l-5.5 5.5a3 3 0 0 1-4.2-4.2l5.1-5.1"/>'),
  send: glyph('<path d="M8 12.5v-9m-3.5 3.5L8 3.5 11.5 7"/>'),
  stop: glyph('<rect x="5" y="5" width="6" height="6" rx="1" fill="currentColor"/>'),
  down: glyph('<path d="m5 6.5 3 3 3-3"/>'),
  chevron: glyph('<path d="m6 4 4 4-4 4"/>'),
  check: glyph('<path d="m3.5 8 3 3 6-6"/>'),
  arrowDown: glyph('<path d="M8 3.5v9m-3.5-3.5L8 12.5l3.5-3.5"/>'),
  minus: glyph('<path d="M4 8h8"/>'),
  review: glyph('<path d="M4 4.5h8M4 8h8M4 11.5h5"/><path d="m10.5 11.5 1.5 1.5 2.5-3"/>'),
  help: glyph('<circle cx="8" cy="8" r="5.5"/><path d="M6.4 6.3a1.7 1.7 0 1 1 2.4 1.5c-.5.3-.8.6-.8 1.2M8 11.2h.01"/>'),
};

const starters = ["explore", "bug", "test", "review"] as const;

export interface ChatAssets {
  readonly style: string;
  readonly i18n: string;
  readonly markdown: string;
  readonly script: string;
}

export function chatHtml(webview: vscode.Webview, assets: ChatAssets): string {
  const lang = language();
  return `<!doctype html>
      <html lang="${lang === "zh" ? "zh-CN" : "en"}" data-prophet-lang="${lang}">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
          <link rel="stylesheet" href="${assets.style}">
          <script defer src="${assets.i18n}"></script>
          <script defer src="${assets.markdown}"></script>
          <script defer src="${assets.script}"></script>
          <title>${t("chat.page.title")}</title>
        </head>
        <body>
          <header class="chat-header">
            <div id="chat-tabs" aria-label="${t("chat.tabs.label")}" role="group"></div>
            <nav aria-label="${t("chat.actions.label")}">
              <button type="button" id="new" class="icon" title="${t("chat.tab.newTitle")}" aria-label="${t("chat.tab.newTitle")}">
                ${icons.plus}
              </button>
              <button type="button" id="history" class="icon" title="${t("chat.tab.history")}" aria-label="${t("chat.tab.history")}">
                ${icons.clock}
              </button>
              <div class="menu-anchor">
                <button type="button" id="more" class="icon" title="${t("chat.tab.more")}" aria-label="${t("chat.tab.more")}"
                  aria-haspopup="menu" aria-expanded="false" aria-controls="more-menu">
                  ${icons.dots}
                </button>
                <div id="more-menu" class="menu" role="menu" aria-label="${t("chat.menu.label")}" hidden>
                  <button type="button" role="menuitem" data-action="rename">${t("chat.menu.rename")}</button>
                  <button type="button" role="menuitem" data-action="export">${t("chat.menu.export")}</button>
                  <button type="button" role="menuitem" data-action="delete" class="menu-danger">${t("chat.menu.delete")}</button>
                  <hr role="separator">
                  <button type="button" role="menuitem" data-action="review">${icons.review}<span>${t("chat.menu.review")}</span></button>
                  <button type="button" role="menuitem" data-action="settings">${icons.sliders}<span>${t("chat.menu.settings")}</span></button>
                  <button type="button" role="menuitem" data-action="help">${icons.help}<span>${t("chat.menu.help")}</span></button>
                </div>
              </div>
            </nav>
          </header>
          <div class="chat-body">
          <main id="scroller" tabindex="0" aria-label="${t("chat.scroller.label")}">
            <button type="button" id="earlier" class="subtle" hidden>${t("chat.earlier")}</button>
            <section id="empty" aria-labelledby="welcome" hidden>
              <div class="empty-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
                  <path d="M12 2.8 14.5 9.5 21.2 12 14.5 14.5 12 21.2 9.5 14.5 2.8 12 9.5 9.5 12 2.8Z"/>
                  <circle cx="12" cy="12" r="1.35" fill="currentColor" stroke="none"/>
                </svg>
              </div>
              <h2 id="welcome">${t("chat.empty.titleNoModel")}</h2>
              <p>${t("chat.empty.hintNoModel")}</p>
              <div class="empty-actions">
                <button type="button" id="setup" class="button primary">${t("chat.empty.addModel")}</button>
                <button type="button" id="open-settings" class="button" hidden>${t("chat.empty.openSettings")}</button>
              </div>
              <div id="starters" class="starters">
                <h3>${t("chat.empty.starters")}</h3>
                <div class="starter-grid">
                  <button type="button" class="starter" data-starter="explore"><strong>${t("chat.starter.explore.title")}</strong><span>${t("chat.starter.explore.prompt")}</span></button>
                  <button type="button" class="starter" data-starter="bug"><strong>${t("chat.starter.bug.title")}</strong><span>${t("chat.starter.bug.prompt")}</span></button>
                  <button type="button" class="starter" data-starter="test"><strong>${t("chat.starter.test.title")}</strong><span>${t("chat.starter.test.prompt")}</span></button>
                  <button type="button" class="starter" data-starter="review"><strong>${t("chat.starter.review.title")}</strong><span>${t("chat.starter.review.prompt")}</span></button>
                </div>
              </div>
            </section>
            <section id="turns"></section>
          </main>
            <button type="button" id="scroll-bottom" class="icon scroll-bottom" title="${t("chat.scrollBottom")}"
              aria-label="${t("chat.scrollBottom")}" hidden>${icons.arrowDown}</button>
          </div>
          <section id="context-details" aria-labelledby="context-heading" hidden>
            <div class="context-header">
              <h2 id="context-heading">${t("chat.context.title")}</h2>
              <button type="button" id="context-close" class="icon" title="${t("chat.context.close")}" aria-label="${t("chat.context.close")}">
                ${icons.minus}
              </button>
            </div>
            <div id="context-summary" class="context-summary" hidden>
              <span id="context-percent"></span>
              <span id="context-total"></span>
            </div>
            <div id="context-bar" aria-hidden="true" hidden>
              <span class="context-system"></span>
              <span class="context-tools"></span>
              <span class="context-conversation"></span>
            </div>
            <dl id="context-breakdown" hidden>
              <dt class="context-system">${t("chat.context.system")}</dt><dd id="context-system"></dd>
              <dt class="context-tools">${t("chat.context.tools")}</dt><dd id="context-tools"></dd>
              <dt class="context-conversation">${t("chat.context.conversation")}</dt><dd id="context-conversation"></dd>
            </dl>
            <fieldset class="overflow-policy">
              <legend>${t("chat.context.overflow.legend")}</legend>
              <div id="overflow">
                <button type="button" data-value="window" title="${t("chat.context.overflow.window.title")}" aria-pressed="false">${t("chat.context.overflow.window")}</button>
                <button type="button" data-value="summary" title="${t("chat.context.overflow.summary.title")}" aria-pressed="false">${t("chat.context.overflow.summary")}</button>
              </div>
            </fieldset>
            <p id="context-note" role="status" hidden></p>
          </section>
          <section id="pending-review" aria-labelledby="pending-review-label" hidden>
            <div class="pending-review-header">
              <button type="button" id="pending-review-toggle" aria-expanded="true" aria-controls="pending-review-files"
                title="${t("chat.pending.toggle")}">
                ${icons.chevron}<span id="pending-review-label">${t("chat.pending.label")}</span>
              </button>
              <button type="button" id="keep-all" class="pending-action pending-keep" title="${t("chat.pending.keepAll")}" aria-label="${t("chat.pending.keepAll")}">
                ${icons.check}<span>${t("chat.pending.keepAll")}</span>
              </button>
              <button type="button" id="undo-all" class="pending-action pending-undo" title="${t("chat.pending.undoAll")}" aria-label="${t("chat.pending.undoAll")}">
                ${icons.close}<span>${t("chat.pending.undoAll")}</span>
              </button>
            </div>
            <ul id="pending-review-files" aria-label="${t("chat.pending.files")}"></ul>
          </section>
          <form class="composer" aria-label="${t("chat.composer.label")}" novalidate>
            <div id="agent-run-status" role="status" aria-atomic="true"></div>
            <div id="editing" class="composer-context" hidden>
              <span>${t("chat.composer.editing")}</span>
              <button type="button" id="cancel-edit" class="subtle">${t("chat.composer.cancelEdit")}</button>
            </div>
            <div id="attachment" class="attachment" hidden>
              ${icons.clip}<span></span>
              <button type="button" id="detach" class="icon" title="${t("chat.composer.selection")}" aria-label="${t("chat.composer.selection")}">
                ${icons.close}
              </button>
            </div>
            <div id="draft-images" class="chat-images" aria-label="${t("chat.composer.images")}" hidden></div>
            <div class="question-editor">
              <div id="question-format" hidden></div>
              <textarea id="question" rows="1" aria-label="${t("chat.composer.message")}" placeholder="${t("chat.composer.placeholder")}"
                aria-autocomplete="list" aria-controls="skill-options" aria-haspopup="listbox"></textarea>
              <div id="skill-suggestions" hidden>
                <div id="skill-status" role="status" hidden></div>
                <div id="skill-options" role="listbox" aria-label="${t("chat.composer.suggestions")}">
                  <div id="skill-matches" role="presentation" hidden></div>
                  <button type="button" role="option" id="manage-skills" tabindex="-1" aria-selected="false">
                    ${icons.plus}<span>${t("chat.composer.manageSkills")}</span>
                  </button>
                </div>
              </div>
            </div>
            <div class="composer-toolbar">
              <span id="yolo-status" class="status" title="${t("chat.composer.yolo.title")}" hidden>${t("chat.composer.yolo")}</span>
              <button type="button" id="attach" class="icon" title="${t("chat.chip.selection.title")}" aria-label="${t("chat.chip.selection.title")}">
                ${icons.clip}
              </button>
              <div id="model-picker" class="model-picker">
                <button type="button" id="model" aria-label="${t("chat.composer.model")}" aria-haspopup="listbox"
                  aria-controls="model-options" aria-expanded="false" disabled>
                  <span id="model-label">${t("chat.composer.modelChoose")}</span>
                  ${icons.down}
                </button>
                <div id="model-options" role="listbox" aria-label="${t("chat.composer.model")}" hidden></div>
              </div>
              <button type="button" id="configure" class="icon" title="${t("chat.composer.settings")}" aria-label="${t("chat.composer.settings")}">
                ${icons.sliders}
              </button>
              <button type="button" id="context-toggle" class="icon" title="${t("chat.context.toggle")}" aria-label="${t("chat.context.toggle")}"
                aria-controls="context-details" aria-expanded="false" hidden>
                <svg class="glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                  <circle class="context-ring-track" cx="8" cy="8" r="5.5"/>
                  <circle id="context-ring" cx="8" cy="8" r="5.5" pathLength="100" stroke-dasharray="0 100"/>
                </svg>
              </button>
              <button type="button" id="stop" class="icon primary-action" title="${t("chat.composer.stop")}" aria-label="${t("chat.composer.stop")}" hidden>
                ${icons.stop}
              </button>
              <button type="submit" id="send" class="icon primary-action" title="${t("chat.composer.send")}" aria-label="${t("chat.composer.sendLabel")}">
                ${icons.send}
              </button>
            </div>
            <div id="notice" role="status"></div>
          </form>
          <dialog id="help-dialog" class="help" aria-labelledby="help-title">
            <header class="help-header">
              <h2 id="help-title">${t("chat.help.title")}</h2>
              <button type="button" id="help-close" class="icon" title="${t("chat.help.close")}" aria-label="${t("chat.help.close")}">
                ${icons.close}
              </button>
            </header>
            <div class="help-body">
              <section>
                <h3>${t("chat.help.input.title")}</h3>
                <ul class="help-list">
                  <li>${t("chat.help.reference")}</li>
                  <li>${t("chat.help.skill")}</li>
                  <li>${t("chat.help.command")}</li>
                  <li>${t("chat.help.attach")}</li>
                  <li>${t("chat.help.image")}</li>
                </ul>
              </section>
              <section>
                <h3>${t("chat.help.keys.title")}</h3>
                <dl class="help-keys">
                  <div><dt><kbd>Enter</kbd></dt><dd>${t("chat.help.key.send")}</dd></div>
                  <div><dt><kbd>Shift</kbd><kbd>Enter</kbd></dt><dd>${t("chat.help.key.newline")}</dd></div>
                  <div><dt><kbd>↑</kbd><kbd>↓</kbd><kbd>Tab</kbd></dt><dd>${t("chat.help.key.suggest")}</dd></div>
                  <div><dt><kbd>Esc</kbd></dt><dd>${t("chat.help.key.close")}</dd></div>
                  <div><dt><kbd>Ctrl</kbd><kbd>Alt</kbd><kbd>L</kbd></dt><dd>${t("chat.help.key.selection")}</dd></div>
                  <div><dt><kbd>Ctrl</kbd><kbd>S</kbd></dt><dd>${t("chat.help.key.save")}</dd></div>
                  <div><dt><kbd>Alt</kbd><kbd>↑</kbd><kbd>↓</kbd></dt><dd>${t("chat.help.key.reviewNav")}</dd></div>
                </dl>
              </section>
              <section>
                <h3>${t("chat.help.agent.title")}</h3>
                <ul class="help-list">
                  <li>${t("chat.help.agent.tools")}</li>
                  <li>${t("chat.help.agent.terminal")}</li>
                  <li>${t("chat.help.agent.review")}</li>
                  <li>${t("chat.help.agent.context")}</li>
                </ul>
              </section>
              <section>
                <h3>${t("chat.help.workspace.title")}</h3>
                <ul class="help-list">
                  <li>${t("chat.help.workspace.prompts")}</li>
                  <li>${t("chat.help.workspace.memory")}</li>
                </ul>
              </section>
            </div>
          </dialog>
        </body>
      </html>`;
}
