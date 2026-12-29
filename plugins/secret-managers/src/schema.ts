import { z } from 'zod'

const required = z.string().trim().min(1)

const HashicorpConfigSchema = z.object({
    url: required,
    namespace: z.string().trim().optional(),
    roleId: required,
    secretId: required,
})

const AwsConfigSchema = z.object({
    accessKeyId: required,
    secretAccessKey: required,
    region: required,
})

const CyberarkConfigSchema = z.object({
    organizationAccountName: required,
    loginId: required,
    url: required,
    apiKey: required,
})

const OnePasswordConfigSchema = z.object({
    serviceAccountToken: required,
})

const ScopeFields = {
    name: required,
    scope: z.enum(['PLATFORM', 'PROJECT']),
    projectIds: z.array(z.string().min(1)).optional(),
}

export const ConnectRequestSchema = z.discriminatedUnion('providerId', [
    z.object({ ...ScopeFields, providerId: z.literal('hashicorp'), config: HashicorpConfigSchema }),
    z.object({ ...ScopeFields, providerId: z.literal('aws'), config: AwsConfigSchema }),
    z.object({ ...ScopeFields, providerId: z.literal('cyberark-conjur'), config: CyberarkConfigSchema }),
    z.object({ ...ScopeFields, providerId: z.literal('onepassword'), config: OnePasswordConfigSchema }),
]).superRefine((data, ctx) => {
    if (data.scope === 'PROJECT' && (data.projectIds === undefined || data.projectIds.length === 0)) {
        ctx.addIssue({ code: 'custom', message: 'Please select at least one project', path: ['projectIds'] })
    }
})

export const ProviderConfigSchema = z.discriminatedUnion('providerId', [
    z.object({ providerId: z.literal('hashicorp'), config: HashicorpConfigSchema }),
    z.object({ providerId: z.literal('aws'), config: AwsConfigSchema }),
    z.object({ providerId: z.literal('cyberark-conjur'), config: CyberarkConfigSchema }),
    z.object({ providerId: z.literal('onepassword'), config: OnePasswordConfigSchema }),
])

export const ProjectIdsSchema = z.array(z.string()).nullable().catch(null)

export type ConnectRequest = z.infer<typeof ConnectRequestSchema>
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>
export type ProviderId = ProviderConfig['providerId']
export type HashicorpConfig = z.infer<typeof HashicorpConfigSchema>
export type AwsConfig = z.infer<typeof AwsConfigSchema>
export type CyberarkConfig = z.infer<typeof CyberarkConfigSchema>
export type OnePasswordConfig = z.infer<typeof OnePasswordConfigSchema>
