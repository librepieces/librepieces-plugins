import { z } from 'zod'

const MAX_AGENT_TEXT_LENGTH = 51_200
const MAX_AGENT_TOOLS = 100
const MAX_AGENT_OUTPUT_FIELDS = 50
const MAX_AGENT_STEP_BUDGET = 1_000
const MAX_AGENT_SHARED_MEMBERS = 200
const MAX_AGENT_PAGE_SIZE = 100
const MAX_AGENT_NAME_LENGTH = 200
const MAX_AGENT_CONFIG_BYTES = 128_000
const DEFAULT_AGENT_MAX_STEPS = 20
const AGENT_ICONS = ['bot', 'sparkles', 'message-square', 'users', 'book-open', 'chart-line', 'calendar', 'mail', 'globe', 'file-text', 'search', 'zap'] as const
const COLORS = ['RED', 'BLUE', 'YELLOW', 'PURPLE', 'GREEN', 'PINK', 'VIOLET', 'ORANGE', 'DARK_GREEN', 'CYAN', 'LAVENDER', 'DEEP_ORANGE'] as const
const VISIBILITIES = ['PROJECT', 'RESTRICTED'] as const
const Id = z.string().min(1).max(64)

const PredefinedInput = z.object({
    auth: z.string().optional(),
    fields: z.record(z.string(), z.object({ mode: z.enum(['agent-decide', 'choose-yourself', 'leave-empty']), value: z.unknown() })),
})

const PieceTool = z.object({
    type: z.literal('PIECE'),
    toolName: z.string().min(1),
    pieceMetadata: z.object({
        pieceName: z.string().min(1),
        pieceVersion: z.string().min(1),
        actionName: z.string().min(1),
        predefinedInput: PredefinedInput.optional(),
    }),
})

const FlowTool = z.object({
    type: z.literal('FLOW'),
    toolName: z.string().min(1),
    externalFlowId: z.string().min(1),
    flowDisplayName: z.string().optional(),
})

const McpTool = z.looseObject({
    type: z.literal('MCP'),
    toolName: z.string().min(1),
    serverUrl: z.url(),
    protocol: z.enum(['sse', 'streamable-http', 'http']),
    auth: z.looseObject({ type: z.enum(['none', 'access_token', 'api_key', 'headers']) }),
})

const KnowledgeBaseTool = z.object({
    type: z.literal('KNOWLEDGE_BASE'),
    toolName: z.string().min(1),
    sourceType: z.enum(['FILE', 'TABLE']),
    sourceId: z.string().min(1),
    sourceName: z.string(),
})

export const AgentTool = z.discriminatedUnion('type', [PieceTool, FlowTool, McpTool, KnowledgeBaseTool])

export const AgentOutputField = z.object({
    displayName: z.string(),
    description: z.string().optional(),
    type: z.enum(['text', 'number', 'boolean']),
})

export const AgentConfig = z.object({
    instructions: z.string().max(MAX_AGENT_TEXT_LENGTH),
    provider: z.string().max(100).nullable().default(null),
    providerConfigId: Id.nullable().default(null),
    modelName: z.string().max(MAX_AGENT_NAME_LENGTH).nullable().default(null),
    modelTierId: Id.nullable().default(null),
    maxSteps: z.number().int().positive().max(MAX_AGENT_STEP_BUDGET).default(DEFAULT_AGENT_MAX_STEPS),
    tools: z.array(AgentTool).max(MAX_AGENT_TOOLS).default([]),
    structuredOutput: z.array(AgentOutputField).max(MAX_AGENT_OUTPUT_FIELDS).default([]),
}).refine((config) => JSON.stringify(config).length <= MAX_AGENT_CONFIG_BYTES, { message: 'agentConfigTooLarge' })

const AgentFields = {
    displayName: z.string().min(1, 'required').max(MAX_AGENT_NAME_LENGTH),
    description: z.string().max(2_000).nullable(),
    icon: z.enum(AGENT_ICONS),
    color: z.enum(COLORS),
    visibility: z.enum(VISIBILITIES).optional(),
    sharedWithUserIds: z.array(Id).max(MAX_AGENT_SHARED_MEMBERS).optional(),
    folderId: Id.nullable(),
    draft: AgentConfig,
}

export const CreateAgentRequest = z.object({ projectId: Id, ...AgentFields })

export const UpdateAgentRequest = z.object(AgentFields).partial().extend({ goLive: z.boolean().optional() })

export const GetAgentQuery = z.object({
    includeUsage: z.enum(['true', 'false']).optional(),
})

export const ListAgentsQuery = z.object({
    projectId: Id.optional(),
    search: z.string().max(200).optional(),
    sort: z.enum(['updated', 'created', 'name']).optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_AGENT_PAGE_SIZE).optional(),
    connectionExternalIds: z.union([z.string(), z.array(z.string())]).optional(),
})

export const ListAgentRunsQuery = z.object({
    projectId: Id,
    agentId: Id,
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_AGENT_PAGE_SIZE).optional(),
})

export const ProjectQuery = z.object({ projectId: Id })

export const CreateAgentRunRequest = z.object({
    instruction: z.string().max(MAX_AGENT_TEXT_LENGTH),
    flowRunId: Id,
    waitpointId: Id,
    agentId: z.string().min(1).optional(),
    modelTierId: Id.optional(),
    modelName: z.string().max(MAX_AGENT_NAME_LENGTH).optional(),
    provider: z.string().max(100).optional(),
    providerConfigId: Id.optional(),
    tools: z.array(AgentTool).max(MAX_AGENT_TOOLS).optional(),
    structuredOutput: z.array(AgentOutputField).max(MAX_AGENT_OUTPUT_FIELDS).optional(),
    maxSteps: z.number().int().positive().max(MAX_AGENT_STEP_BUDGET).optional(),
})

export const agentDefaults = { icon: 'bot', color: 'BLUE', maxSteps: DEFAULT_AGENT_MAX_STEPS } as const

export type AgentConfig = z.infer<typeof AgentConfig>
export type AgentTool = z.infer<typeof AgentTool>
export type AgentOutputField = z.infer<typeof AgentOutputField>
