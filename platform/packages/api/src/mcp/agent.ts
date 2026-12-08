import type { MCPManager } from './MCPManager';
import type { RequestBody } from '~/types';
import { withMCPAgentContext } from './request';
import { guardControlledTool } from '~/stella/control';

type ToolInvocation = Parameters<MCPManager['callTool']>[0];
export type AgentMCPToolInvoker = (
  manager: Pick<MCPManager, 'callTool'>,
  invocation: ToolInvocation,
) => ReturnType<MCPManager['callTool']>;

/** Own the tool identity and request-scoped invocation options across construction and retries. */
export function createAgentMCPTool<
  T extends {
    agentId?: string;
    requestBody?: RequestBody;
    imageInputMimeTypes?: readonly string[];
  },
  R,
>(input: T, construct: (bound: T & { invokeTool: AgentMCPToolInvoker }) => R): R {
  const { agentId, imageInputMimeTypes } = input;
  return construct({
    ...input,
    requestBody: withMCPAgentContext(input.requestBody, agentId),
    /** STELLA : les outils qui agissent sur la machine passent par le mode contrôle (pause, reprise, journal). */
    invokeTool: (manager, invocation) =>
      guardControlledTool(
        {
          userId: invocation.user?.id,
          serverName: invocation.serverName,
          toolName: invocation.toolName,
          toolArguments: invocation.toolArguments,
          conversationId: invocation.requestBody?.conversationId,
          signal: invocation.options?.signal,
        },
        () =>
          manager.callTool({
            ...invocation,
            requestBody: withMCPAgentContext(invocation.requestBody, agentId),
            ...(imageInputMimeTypes !== undefined && invocation.imageInputMimeTypes === undefined
              ? { imageInputMimeTypes }
              : {}),
          }),
      ),
  });
}
