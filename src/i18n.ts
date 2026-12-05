import { createRequire } from "node:module";
import * as vscode from "vscode";

export type Language = "zh" | "en";

interface Catalog {
  setLanguage(language: string): string;
  t(key: string, params?: Record<string, string | number>): string;
}

// The webviews load the same file as a script, so the host and the views always share one table.
const catalog = createRequire(__filename)("../media/i18n.js") as Catalog;

export function language(): Language {
  try {
    const setting = vscode.workspace.getConfiguration("prophet").get<string>("ui.language", "auto");
    if (setting === "zh-cn" || setting === "zh") return "zh";
    if (setting === "en") return "en";
    return vscode.env.language.toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch {
    // A host without the configuration API (for example a test double) keeps the original Chinese text.
    return "zh";
  }
}

export function t(key: string, params?: Record<string, string | number>): string {
  catalog.setLanguage(language());
  return catalog.t(key, params);
}
