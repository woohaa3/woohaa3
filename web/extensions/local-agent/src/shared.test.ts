import { expect, it } from "vitest";
import {
  LOCAL_AGENT_TERMINAL_TOOLS,
  localAgentConnectionName,
  localAgentTerminalToolForAdapter,
} from "./shared.js";

it.each([
  ["codex-appserver", "Codex App Server（本机）", "本地 ChatGPT"],
  ["opencode-server", "OpenCode Server（本机）", "本地 OpenCode"],
  ["codebuddy-server", "CodeBuddy Server（本机）", "本地 CodeBuddy"],
])("%s 的历史默认名称更新展示，自定义名称原样保留", (adapterId, previous, current) => {
  expect(localAgentConnectionName(adapterId, previous)).toBe(current);
  expect(localAgentConnectionName(adapterId, current)).toBe(current);
  expect(localAgentConnectionName(adapterId, "我的创作助手")).toBe("我的创作助手");
  expect(localAgentConnectionName(adapterId, `我的 ${previous}`)).toBe(`我的 ${previous}`);
});

it("LOCAL_AGENT_TERMINAL_TOOLS 覆盖内置终端工具并正确映射 adapter", () => {
  expect(LOCAL_AGENT_TERMINAL_TOOLS.map((t) => t.toolId)).toEqual([
    "codex",
    "claude",
    "agy",
    "opencode",
    "codebuddy",
    "dsh-tui",
  ]);
  expect(localAgentTerminalToolForAdapter("codex-appserver")).toBe("codex");
  expect(localAgentTerminalToolForAdapter("opencode-server")).toBe("opencode");
  expect(localAgentTerminalToolForAdapter("codebuddy-server")).toBe("codebuddy");
  expect(localAgentTerminalToolForAdapter("unknown")).toBeNull();
});
