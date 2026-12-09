import * as vscode from "vscode";
import { t } from "./i18n";

export function isUnregisteredSetting(error: unknown, key: string): boolean {
  return error instanceof Error && error.message.includes(`prophet.${key}`) &&
    /not a registered configuration/i.test(error.message);
}

export async function updateProphetSetting(key: string, value: unknown): Promise<void> {
  const config = vscode.workspace.getConfiguration("prophet");
  try {
    await config.update(key, value, vscode.ConfigurationTarget.Global);
  } catch (error) {
    // The extension can be running the new version while the window still uses the old manifest.
    if (!isUnregisteredSetting(error, key) && config.inspect(key)?.defaultValue !== undefined) throw error;
    const message = t("settings.error.reloadRequired");
    const reload = t("settings.reloadWindow");
    void vscode.window.showWarningMessage(message, reload).then(choice => {
      if (choice === reload) return vscode.commands.executeCommand("workbench.action.reloadWindow");
    });
    throw new Error(message);
  }
}
