import { z } from 'zod'

const MAX_TEXT_LENGTH = 255

const record = z.record(z.string(), z.unknown())

const manyFromQuery = z.union([z.string(), z.array(z.string())]).optional().transform((value) => value === undefined ? undefined : [value].flat())

export const UpsertGlobalConnectionSchema = z.object({
    displayName: z.string().max(MAX_TEXT_LENGTH),
    pieceName: z.string().min(1).max(MAX_TEXT_LENGTH),
    pieceVersion: z.string().max(MAX_TEXT_LENGTH).optional(),
    externalId: z.string().min(1).max(MAX_TEXT_LENGTH).optional(),
    scope: z.literal('PLATFORM'),
    type: z.string().min(1).max(MAX_TEXT_LENGTH),
    value: record,
    projectIds: z.array(z.string().min(1).max(MAX_TEXT_LENGTH)),
    metadata: record.optional(),
    preSelectForNewProjects: z.boolean().optional(),
})

export const UpdateGlobalConnectionSchema = z.object({
    displayName: z.string().min(1).max(MAX_TEXT_LENGTH),
    projectIds: z.array(z.string().min(1).max(MAX_TEXT_LENGTH)).optional(),
    metadata: record.optional(),
    preSelectForNewProjects: z.boolean().optional(),
})

export const ListGlobalConnectionsSchema = z.object({
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().positive().optional(),
    displayName: z.string().optional(),
    pieceName: manyFromQuery,
    status: manyFromQuery.pipe(z.array(z.enum(['ACTIVE', 'MISSING', 'ERROR'])).optional()),
    scope: z.literal('PLATFORM').optional(),
})

export const ConnectionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export type UpsertGlobalConnection = z.infer<typeof UpsertGlobalConnectionSchema>
export type UpdateGlobalConnection = z.infer<typeof UpdateGlobalConnectionSchema>
export type ListGlobalConnections = z.infer<typeof ListGlobalConnectionsSchema>
