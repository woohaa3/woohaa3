/**
 * 终端启动时的 Provider 凭据解析。
 *
 * 只接受 serviceConnectionId。baseUrl / apiKey / wireApi 一律从服务连接注册表解析，
 * 前端请求体里的同名字段会被忽略。
 */
import type { ServiceConnectionActor, ServiceConnectionRegistry } from "@woohaa3/application-service";
import type { AgentProviderWireApi, ServiceConnectionProtocol, ServiceConnectionView } from "@woohaa3/contracts";

export type ResolvedTerminalProvider = {
  serviceConnectionId: string;
  wireApi: AgentProviderWireApi;
  baseUrl: string;
  apiKey: string;
  model: string | null;
  configRevision: number;
  credentialEpoch: number;
};

export function wireApiForProtocol(protocol: string): AgentProviderWireApi {
  if (protocol === "responses") return "openai-responses";
  if (protocol === "messages") return "anthropic-messages";
  return "chat-completions";
}

const AGENT_WIRE_PROTOCOLS = new Set<string>(["responses", "messages", "chat-completions"]);

function textCapabilities(view: ServiceConnectionView) {
  const all = view.capabilities.filter((item) => item.purpose === "text");
  const wire = all.filter((item) => AGENT_WIRE_PROTOCOLS.has(item.protocol));
  return wire.length > 0 ? wire : all;
}

function bindingMatchesModel(modelKeys: readonly string[], modelId: string, consumerId: string): boolean {
  return modelKeys.some((key) => key === modelId || key === `${consumerId}:${modelId}`);
}

export async function resolveTerminalProviderCredential(
  registry: Pick<ServiceConnectionRegistry, "get" | "resolve">,
  actor: ServiceConnectionActor,
  serviceConnectionId: string,
  requestedModel?: string
): Promise<ResolvedTerminalProvider> {
  const view = await registry.get(actor, serviceConnectionId);
  if (!view || view.removed) {
    throw Object.assign(new Error("服务连接不存在"), { code: "not-found" });
  }
  if (!view.enabled) {
    throw Object.assign(new Error("服务连接已停用"), { code: "unavailable" });
  }
  const capabilities = textCapabilities(view);
  if (capabilities.length === 0) {
    throw Object.assign(new Error("服务连接没有文本模型能力"), { code: "invalid" });
  }
  const modelId = requestedModel && capabilities.some((item) => item.modelId === requestedModel)
    ? requestedModel
    : capabilities[0]!.modelId;
  const capability = capabilities.find((item) => item.modelId === modelId) ?? capabilities[0]!;
  const protocol = capability.protocol;
  const matchingBindings = view.bindings.filter((item) =>
    item.purposes.includes("text") && bindingMatchesModel(item.modelKeys, capability.modelId, item.consumerId)
  );
  const binding = matchingBindings.find((item) => item.consumer === "agent" && item.consumerId === `shared:${protocol}`)
    ?? matchingBindings.find((item) => item.consumer === "agent")
    ?? matchingBindings[0];
  if (!binding) {
    throw Object.assign(new Error("服务连接没有可用的文本绑定"), { code: "invalid" });
  }
  const endpoint = view.endpoints.find((item) => item.protocol === protocol)?.baseUrl
    ?? view.endpoints.find((item) => item.protocol === binding.consumerId.replace(/^shared:/, "") as ServiceConnectionProtocol)?.baseUrl;
  if (!endpoint) {
    throw Object.assign(new Error("服务连接缺少文本协议地址"), { code: "invalid" });
  }
  const resolved = await registry.resolve(actor, binding.extensionId, {
    serviceConnectionId,
    bindingId: binding.bindingId,
    purpose: "text",
    protocol,
    modelId: capability.modelId,
    endpoint,
    configRevision: view.configRevision,
    credentialEpoch: view.credentialEpoch
  });
  return {
    serviceConnectionId,
    wireApi: wireApiForProtocol(protocol),
    baseUrl: resolved.endpoint,
    apiKey: resolved.secret,
    model: capability.modelId,
    configRevision: resolved.configRevision,
    credentialEpoch: resolved.credentialEpoch
  };
}
