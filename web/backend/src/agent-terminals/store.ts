/**
 * 自定义终端工具与 Provider 推荐覆盖的本机持久化。
 *
 * 只保存命令行与覆盖选择，不保存任何 Provider 密钥。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveDataDir } from "../host/base/identity.js";
import type { AgentCatalogToolId } from "@woohaa3/contracts";

export type CustomAgentToolRecord = {
  id: string;
  label: string;
  command: string[];
  description?: string;
};

export type AgentTerminalStoreData = {
  tools: CustomAgentToolRecord[];
  overrides: Record<string, Exclude<AgentCatalogToolId, "custom"> | null>;
  disabledTools: string[];
};

const EMPTY: AgentTerminalStoreData = { tools: [], overrides: {}, disabledTools: [] };

export type AgentTerminalStore = {
  filePath: string;
  read(): AgentTerminalStoreData;
  getTool(id: string): CustomAgentToolRecord | null;
  saveTool(input: { id?: string; label: string; command: string[]; description?: string }): CustomAgentToolRecord;
  deleteTool(id: string): boolean;
  setOverride(serviceConnectionId: string, overrideToolId: Exclude<AgentCatalogToolId, "custom"> | null): void;
  setToolEnabled(toolId: string, enabled: boolean): boolean;
};

export function agentTerminalStorePath(env: Record<string, string | undefined>, filePath?: string): string {
  return filePath ?? path.join(resolveDataDir(env), "custom-agent-tools.json");
}

function isToolId(value: unknown): value is Exclude<AgentCatalogToolId, "custom"> {
  return value === "codex" || value === "claude" || value === "agy" || value === "opencode" || value === "codebuddy" || value === "dsh-tui";
}

function parseStore(raw: string): AgentTerminalStoreData {
  try {
    const parsed = JSON.parse(raw) as { tools?: unknown; overrides?: unknown; disabledTools?: unknown };
    const tools = Array.isArray(parsed.tools)
      ? parsed.tools.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const entry = item as Record<string, unknown>;
          if (typeof entry.id !== "string" || typeof entry.label !== "string" || !Array.isArray(entry.command)) return [];
          const command = entry.command.filter((part): part is string => typeof part === "string" && part.length > 0);
          if (command.length === 0) return [];
          return [{
            id: entry.id,
            label: entry.label,
            command,
            ...(typeof entry.description === "string" ? { description: entry.description } : {})
          }];
        })
      : [];
    const overrides: AgentTerminalStoreData["overrides"] = {};
    if (parsed.overrides && typeof parsed.overrides === "object" && !Array.isArray(parsed.overrides)) {
      for (const [key, value] of Object.entries(parsed.overrides)) {
        if (value === null || isToolId(value)) overrides[key] = value;
      }
    }
    const disabledTools = Array.isArray(parsed.disabledTools)
      ? [...new Set(parsed.disabledTools
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0))]
      : [];
    return { tools, overrides, disabledTools };
  } catch {
    return { tools: [], overrides: {}, disabledTools: [] };
  }
}

export function createAgentTerminalStore(options: {
  env?: Record<string, string | undefined>;
  filePath?: string;
} = {}): AgentTerminalStore {
  const filePath = agentTerminalStorePath(options.env ?? process.env, options.filePath);
  const read = (): AgentTerminalStoreData => {
    try {
      return parseStore(fs.readFileSync(filePath, "utf8"));
    } catch {
      return { tools: [...EMPTY.tools], overrides: { ...EMPTY.overrides }, disabledTools: [...EMPTY.disabledTools] };
    }
  };
  const write = (data: AgentTerminalStoreData) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  };
  return {
    filePath,
    read,
    getTool(id) {
      const target = id.trim();
      if (!target) return null;
      return read().tools.find((item) => item.id === target) ?? null;
    },
    saveTool(input) {
      const label = input.label.trim();
      const command = input.command.map((part) => part.trim()).filter((part) => part.length > 0);
      if (!label || command.length === 0) throw Object.assign(new Error("自定义工具缺少名称或命令"), { code: "invalid" });
      const data = read();
      const id = input.id?.trim() || `custom-${randomUUID()}`;
      const record: CustomAgentToolRecord = {
        id,
        label,
        command,
        ...(input.description?.trim() ? { description: input.description.trim() } : {})
      };
      const index = data.tools.findIndex((item) => item.id === id);
      if (index >= 0) data.tools[index] = record;
      else data.tools.push(record);
      write(data);
      return record;
    },
    deleteTool(id) {
      const data = read();
      const next = data.tools.filter((item) => item.id !== id);
      if (next.length === data.tools.length) return false;
      const disabledTools = data.disabledTools.filter((item) => item !== id);
      write({ ...data, tools: next, disabledTools });
      return true;
    },
    setOverride(serviceConnectionId, overrideToolId) {
      const data = read();
      if (overrideToolId === null) delete data.overrides[serviceConnectionId];
      else data.overrides[serviceConnectionId] = overrideToolId;
      write(data);
    },
    setToolEnabled(toolId, enabled) {
      const id = toolId.trim();
      if (!id) throw Object.assign(new Error("工具标识无效"), { code: "invalid" });
      const data = read();
      const disabled = new Set(data.disabledTools);
      if (enabled) disabled.delete(id);
      else disabled.add(id);
      write({ ...data, disabledTools: [...disabled] });
      return enabled;
    }
  };
}
