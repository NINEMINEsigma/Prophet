import * as vscode from "vscode";

const key = "agent.autoApproveTerminal";
const fallbackKey = "prophet.terminalApprovalFallback";

export class TerminalApproval {
  constructor(private readonly profile: vscode.Memento) {}

  get automatic(): boolean {
    return this.profile.get<boolean>(fallbackKey) ?? vscode.workspace.getConfiguration("prophet").get(key, false);
  }

  async setAutomatic(value: boolean) {
    const config = vscode.workspace.getConfiguration("prophet");
    if (config.inspect<boolean>(key)?.defaultValue !== undefined) {
      try {
        await config.update(key, value, vscode.ConfigurationTarget.Global);
      } catch (error) {
        // A reloaded extension host can see the manifest before the settings writer does.
        if (!(error instanceof Error) || !error.message.includes("prophet." + key)
          || !/not a registered configuration/i.test(error.message)) throw error;
        await this.profile.update(fallbackKey, value);
        return;
      }
      await this.profile.update(fallbackKey, undefined);
    } else {
      await this.profile.update(fallbackKey, value);
    }
  }

  async restore() {
    const value = this.profile.get<boolean>(fallbackKey);
    if (value !== undefined && vscode.workspace.getConfiguration("prophet").inspect(key)?.defaultValue !== undefined) {
      await this.setAutomatic(value);
    }
  }
}
