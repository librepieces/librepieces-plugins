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

const ScimName = z.object({
    givenName: z.string().nullish(),
    familyName: z.string().nullish(),
    formatted: z.string().nullish(),
})

const ScimEmail = z.object({
    value: z.string(),
    type: z.string().nullish(),
    primary: z.unknown().optional(),
})

const ScimMember = z.object({
    value: z.string().min(1),
    display: z.string().nullish(),
})

export const UserRequest = z.object({
    externalId: z.string().nullish(),
    userName: z.string().min(1),
    name: ScimName.nullish(),
    displayName: z.string().nullish(),
    emails: z.array(ScimEmail).nullish(),
    active: z.unknown().optional(),
    [SCIM_CUSTOM_USER_SCHEMA]: z.object({ platformRole: z.string().nullish() }).nullish(),
})

export const GroupRequest = z.object({
    externalId: z.string().nullish(),
    displayName: z.string().trim().min(1),
    members: z.array(ScimMember).nullish(),
})

export const PatchRequest = z.object({
    Operations: z.array(z.object({
        op: z.string().transform((value) => value.trim().toLowerCase()).pipe(z.enum(['add', 'remove', 'replace'])),
        path: z.string().nullish(),
        value: z.unknown().optional(),
    })),
})

export type UserRequest = z.infer<typeof UserRequest>
export type GroupRequest = z.infer<typeof GroupRequest>
export type PatchRequest = z.infer<typeof PatchRequest>
export type PatchOperation = PatchRequest['Operations'][number]
