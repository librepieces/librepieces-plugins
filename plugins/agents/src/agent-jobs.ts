import { AgentRunJob, ServerContext } from '@librepieces/plugin-sdk/server'
import { AgentConfig, AgentOutputField, AgentTool } from './agent-schemas'

export const agentJobs = {
    async toolFields({ ctx, projectId, tools, structuredOutput, maxSteps }: { ctx: ServerContext, projectId: string, tools: AgentTool[], structuredOutput: AgentOutputField[], maxSteps: number | undefined }): Promise<Pick<AgentRunJob, 'tools' | 'flowTools' | 'structuredOutput' | 'maxSteps'>> {
        const flowRefs = tools.flatMap((tool) => tool.type === 'FLOW' ? [{ toolName: tool.toolName, externalFlowId: tool.externalFlowId, ...(tool.flowDisplayName === undefined ? {} : { flowDisplayName: tool.flowDisplayName }) }] : [])
        const flowTools = flowRefs.length === 0 ? [] : await ctx.agents.resolveFlowTools({ projectId, tools: flowRefs })
        return {
            tools: tools.filter((tool) => tool.type !== 'FLOW'),
            flowTools,
            structuredOutput,
            ...(maxSteps === undefined ? {} : { maxSteps }),
        }
    },

    modelFields({ config }: { config: Pick<AgentConfig, 'modelName' | 'modelTierId' | 'provider' | 'providerConfigId'> }): Pick<AgentRunJob, 'modelName' | 'modelTierId' | 'provider' | 'providerConfigId'> {
        return {
            modelName: config.modelName,
            ...(config.modelTierId === null ? {} : { modelTierId: config.modelTierId }),
            ...(config.provider === null ? {} : { provider: config.provider }),
            ...(config.providerConfigId === null ? {} : { providerConfigId: config.providerConfigId }),
        }
    },

    connectionOf({ auth }: { auth: string | undefined }): string | undefined {
        if (auth === undefined || auth.length === 0) {
            return undefined
        }
        const match = CONNECTION_REFERENCE.exec(auth)
        return match?.[1] ?? auth
    },
}

const CONNECTION_REFERENCE = /connections\[['"]([^'"]+)['"]\]/
