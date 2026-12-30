import { z } from 'zod'

const MAX_TEXT_LENGTH = 255

const MAX_SECRET_LENGTH = 4096

export const UpsertOAuthAppSchema = z.object({
    pieceName: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
    clientId: z.string().trim().min(1).max(MAX_SECRET_LENGTH),
    clientSecret: z.string().min(1).max(MAX_SECRET_LENGTH),
})

export const ListOAuthAppsSchema = z.object({
    limit: z.coerce.number().int().positive().optional(),
    cursor: z.string().min(1).optional(),
})

export const OAuthAppIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

export type UpsertOAuthApp = z.infer<typeof UpsertOAuthAppSchema>
export type ListOAuthApps = z.infer<typeof ListOAuthAppsSchema>
