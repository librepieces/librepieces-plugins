import { z } from 'zod'

const SAFE_FILENAME = /^[^\x00-\x1f\r\n]*$/
const MAX_FILE_BASE64_CHARS = Math.ceil(10 * 1024 * 1024 * 4 / 3)
const MAX_AGENT_TEXT_LENGTH = 51_200
const MAX_MEMORIES = 200
const MAX_MEMORY_LENGTH = 1_000
const MAX_INSTRUCTIONS_LENGTH = 10_000
const CHAT_ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/csv', 'text/markdown', 'application/json', 'application/pdf'] as const

const AgentMessageFile = z.object({
    name: z.string().min(1).max(255).refine((value) => SAFE_FILENAME.test(value), { message: 'invalidFileName' }),
    mimeType: z.enum(CHAT_ALLOWED_MIME_TYPES),
    data: z.string().max(MAX_FILE_BASE64_CHARS),
})

const NullableId = z.string().min(1).max(64).nullable()

export const CreateConversationRequest = z.object({
    title: z.string().max(500).nullable().optional(),
    modelName: z.string().max(200).nullable().optional(),
    modelTierId: NullableId.optional(),
    providerConfigId: NullableId.optional(),
    agentId: z.string().optional(),
    builder: z.boolean().optional(),
    projectId: z.string().optional(),
})

export const UpdateConversationRequest = z.object({
    title: z.string().max(500).nullable().optional(),
    modelName: z.string().max(200).nullable().optional(),
    modelTierId: NullableId.optional(),
    providerConfigId: NullableId.optional(),
})

export const ListConversationsQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
    agentId: z.string().optional(),
})

export const PickerConnectionsQuery = z.object({
    pieceName: z.string().min(1).max(200).optional(),
})

export const SendMessageRequest = z.object({
    content: z.string().max(MAX_AGENT_TEXT_LENGTH),
    runId: z.string().regex(/^[0-9a-zA-Z]{21}$/).optional(),
    files: z.array(AgentMessageFile).max(10).optional(),
    messageSource: z.enum(['onboarding']).optional(),
    pageContext: z.unknown().optional(),
}).refine((value) => value.content.length > 0 || (value.files !== undefined && value.files.length > 0), { message: 'messageRequiresContentOrFiles' })

export const FeedbackRequest = z.object({
    rating: z.enum(['up', 'down']).nullable(),
    reasons: z.array(z.enum(['incorrect_or_incomplete', 'not_what_i_asked_for', 'slow_or_buggy', 'style_or_tone', 'safety_or_security', 'other'])).max(6).optional(),
    comment: z.string().max(2000).optional(),
})

export const ToolApprovalRequest = z.object({
    approved: z.boolean(),
    payload: z.record(z.string(), z.unknown()).optional(),
})

export const ResourcePageContext = z.object({
    kind: z.enum(['flow', 'table']),
    id: z.string().regex(/^[0-9a-zA-Z]{21}$/),
    projectId: z.string().regex(/^[0-9a-zA-Z]{21}$/),
    label: z.string().max(200).optional(),
    stepName: z.string().max(128).optional(),
})

export const AdminPageContext = z.object({
    kind: z.literal('platform-admin'),
    doc: z.string().max(100).optional(),
})

export const UpdateMemoryRequest = z.object({
    instructions: z.string().max(MAX_INSTRUCTIONS_LENGTH).nullable(),
    memories: z.object({
        next: z.array(z.string().max(MAX_MEMORY_LENGTH)).max(MAX_MEMORIES),
        base: z.array(z.string()).max(MAX_MEMORIES * 2),
    }).optional(),
})

export const ImportMemoryRequest = z.object({
    text: z.string().max(100_000),
})

export const InstructMemoryRequest = z.object({
    instruction: z.string().min(1).max(MAX_MEMORY_LENGTH),
})

export const memoryLimits = { maxMemories: MAX_MEMORIES, maxMemoryLength: MAX_MEMORY_LENGTH }
