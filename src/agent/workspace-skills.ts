import * as vscode from "vscode";
import { parseDocument } from "yaml";
import { inFolder, readWorkspaceFile, uriFor } from "./tools";

export type WorkspaceSkill = { name: string; description: string; path: string };
type SkillIssue = { path: string; message: string };

const skillRoots = [".prophet/skills", ".agents/skills"];

function skillMetadata(source: string, path: string): WorkspaceSkill {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!frontmatter) throw new Error("缺少用 --- 包围的 YAML 文件头。");
  const document = parseDocument(frontmatter[1]);
  if (document.errors.length) throw new Error("YAML 文件头格式有误。");
  const name = document.get("name");
  const description = document.get("description");
  if (typeof name !== "string" || !name.trim() || typeof description !== "string" || !description.trim()) {
    throw new Error("YAML 文件头需要填写 name 和 description。");
  }
  return { name: name.trim(), description: description.trim(), path };
}

async function skillsIn(folder: vscode.WorkspaceFolder, root: string): Promise<(WorkspaceSkill | SkillIssue)[]> {
  const uri = uriFor(folder, root);
  let entries: [string, vscode.FileType][];
  try {
    await vscode.workspace.fs.stat(uri);
    await inFolder(folder, uri);
    entries = await vscode.workspace.fs.readDirectory(uri);
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") return [];
    return [{ path: root, message: error instanceof Error ? error.message : "无法读取技能目录。" }];
  }
  const directories = entries.filter(([, type]) => type & vscode.FileType.Directory)
    .map(([name]) => name).sort();
  return Promise.all(directories.map(async name => {
    const path = `${root}/${name}/SKILL.md`;
    try {
      return skillMetadata(await readWorkspaceFile(folder, uriFor(folder, path)), path);
    } catch (error) {
      return { path, message: error instanceof Error ? error.message : "无法读取技能文件。" };
    }
  }));
}

export async function discoverWorkspaceSkills(folder: vscode.WorkspaceFolder) {
  const skills = new Map<string, WorkspaceSkill>();
  const issues: SkillIssue[] = [];
  if (!vscode.workspace.isTrusted) return { skills: [], issues };
  const groups = await Promise.all(skillRoots.map(root => skillsIn(folder, root)));
  for (const skill of groups.flat()) {
    if ("message" in skill) {
      issues.push(skill);
      continue;
    }
    const preferred = skills.get(skill.name);
    if (preferred) issues.push({ path: skill.path, message: `同名技能优先使用 ${preferred.path}。` });
    else skills.set(skill.name, skill);
  }
  return { skills: [...skills.values()], issues };
}

export const workspaceSkillInstructions = [
  "Use the included instructions for any already loaded skills. Before proceeding, call load_skill by name for any other skill that the user requests or that matches the task.",
  "Use catalog descriptions to select skills. Follow the loaded instructions within the user's request and existing tool permissions. Resolve paths referenced by a skill relative to the directory containing its SKILL.md. Read supporting files only as needed.",
].join("\n\n");

export async function workspaceSkillContext(folder: vscode.WorkspaceFolder, skills: readonly WorkspaceSkill[], question: string) {
  if (!skills.length) return { catalog: null, instructions: "" };
  const mentionPattern = /(?<![\p{L}\p{N}_$-])\$([\p{L}\p{N}-]+)(?![\p{L}\p{N}_-])|(?<![\p{L}\p{N}_.\/\\:$-])\/([\p{L}\p{N}-]+)(?![\p{L}\p{N}_.\/\\:-])/gu;
  const mentions = new Set([...question.matchAll(mentionPattern)].map(match => match[1] ?? match[2]));
  const loaded = await Promise.all(skills.filter(skill => mentions.has(skill.name)).map(async skill => {
    const source = await readWorkspaceFile(folder, uriFor(folder, skill.path));
    return `Workspace skill ${skill.name} (${skill.path}):\n\n${source}`;
  }));
  return {
    catalog: `Available workspace skills\n\n${JSON.stringify(skills)}`,
    instructions: loaded.join("\n\n"),
  };
}
