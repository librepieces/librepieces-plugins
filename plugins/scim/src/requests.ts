import { z } from 'zod'
import { SCIM_CUSTOM_USER_SCHEMA, ScimFailure } from './scim'

export const requests = {
    parse<T>({ schema, body }: { schema: z.ZodType<T>, body: unknown }): T {
        const result = schema.safeParse(body)
        if (!result.success) {
            const issue = result.error.issues[0]
            const where = issue === undefined || issue.path.length === 0 ? '' : ` at ${issue.path.join('.')}`
            throw new ScimFailure({ status: 400, detail: `Invalid request body${where}: ${issue?.message ?? 'unknown error'}`, scimType: 'invalidSyntax' })
        }
        return result.data
    },
}

const MAX_SCIM_TEXT_LENGTH = 255
const MAX_SCIM_EMAIL_LENGTH = 320
const MAX_SCIM_PATH_LENGTH = 1024
const MAX_SCIM_LIST_LENGTH = 1000
const MAX_SCIM_MEMBER_COUNT = 10000

const ScimName = z.object({
    givenName: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
    familyName: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
    formatted: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
})

const ScimEmail = z.object({
    value: z.string().max(MAX_SCIM_EMAIL_LENGTH),
    type: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
    primary: z.unknown().optional(),
})

const ScimMember = z.object({
    value: z.string().min(1).max(MAX_SCIM_TEXT_LENGTH),
    display: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
})

export const UserRequest = z.object({
    externalId: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
    userName: z.string().min(1).max(MAX_SCIM_EMAIL_LENGTH),
    name: ScimName.nullish(),
    displayName: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
    emails: z.array(ScimEmail).max(MAX_SCIM_LIST_LENGTH).nullish(),
    active: z.unknown().optional(),
    [SCIM_CUSTOM_USER_SCHEMA]: z.object({ platformRole: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish() }).nullish(),
})

export const GroupRequest = z.object({
    externalId: z.string().max(MAX_SCIM_TEXT_LENGTH).nullish(),
    displayName: z.string().trim().min(1).max(MAX_SCIM_TEXT_LENGTH),
    members: z.array(ScimMember).max(MAX_SCIM_MEMBER_COUNT).nullish(),
})

export const PatchRequest = z.object({
    Operations: z.array(z.object({
        op: z.string().max(MAX_SCIM_TEXT_LENGTH).transform((value) => value.trim().toLowerCase()).pipe(z.enum(['add', 'remove', 'replace'])),
        path: z.string().max(MAX_SCIM_PATH_LENGTH).nullish(),
        value: z.unknown().optional(),
    })).max(MAX_SCIM_LIST_LENGTH),
})

export const SCIM_LIMITS = { textLength: MAX_SCIM_TEXT_LENGTH }

export type UserRequest = z.infer<typeof UserRequest>
export type GroupRequest = z.infer<typeof GroupRequest>
export type PatchRequest = z.infer<typeof PatchRequest>
export type PatchOperation = PatchRequest['Operations'][number]
