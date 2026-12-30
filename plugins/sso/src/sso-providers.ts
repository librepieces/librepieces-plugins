import { LiveSamlChange, LiveSamlOutcome, PluginRequest, ServerContext, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { emailDomains, ONLY_METHOD_LEFT } from './email-domains'
import { ssoErrors } from './errors'
import { LiveSaml, PlatformSignIn, platformStore, SamlSetupBody } from './platform-store'
import { samlConfig } from './saml-config'
import { ssoProviderStore, SsoProviderSummary } from './sso-provider-store'
import { values } from './values'

function register({ ctx }: { ctx: ServerContext }): void {
    ctx.http.route({
        method: 'GET',
        path: '/sso-providers',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => {
            const providers = await ssoProviderStore.list({ executor: ctx.database, platformId: values.platformOf({ request }) })
            return { body: providers.map((provider) => ssoProviderStore.summaryOf({ provider })) }
        },
    })
    ctx.http.route({
        method: 'POST',
        path: '/sso-providers',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => ({ status: 201, body: await create({ ctx, request }) }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/sso-providers/:id',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => ({ body: await update({ ctx, request }) }),
    })
    ctx.http.route({
        method: 'DELETE',
        path: '/sso-providers/:id',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => {
            await remove({ ctx, request })
            return { status: 200, body: null }
        },
    })
}

async function followLiveSaml({ change, ctx }: { change: LiveSamlChange, ctx: ServerContext }): Promise<LiveSamlOutcome> {
    const { platformId, saml, tx } = change
    const provider = await ssoProviderStore.findLive({ executor: tx, platformId, lock: true })
    if (saml === null) {
        if (provider === null || provider.status !== 'ENABLED') {
            return 'unchanged'
        }
        await ssoProviderStore.setStatus({ executor: tx, platformId, id: provider.id, status: 'DISABLED' })
        return 'disabled'
    }
    if (provider === null) {
        await ssoProviderStore.insert({ executor: tx, id: ctx.ids.newId(), platformId, status: 'ENABLED', saml })
        return 'connected'
    }
    const same = ssoProviderStore.sameSaml({ left: provider.saml, right: saml })
    if (provider.status === 'ENABLED' && same) {
        return 'unchanged'
    }
    await ssoProviderStore.update({ executor: tx, platformId, id: provider.id, status: 'ENABLED', saml })
    return provider.status === 'ENABLED' ? 'replaced' : 'enabled'
}

async function create({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<SsoProviderSummary> {
    const platformId = values.platformOf({ request })
    const parsed = CreateBody.safeParse(request.body)
    if (!parsed.success) {
        throw ssoErrors.invalidRequest({ message: 'Paste the identity provider metadata and certificate.' })
    }
    const saml = parsed.data.config
    await samlConfig.assertUsable({ saml, outbound: ctx.outbound, cache: ctx.cache })
    const provider = await ctx.database.transaction(async (tx) => {
        await lockPlatform({ ctx, tx, platformId })
        await assertHasVerifiedDomain({ tx, platformId })
        const existing = await ssoProviderStore.findLive({ executor: tx, platformId, lock: true })
        if (existing !== null) {
            throw ssoErrors.conflict({ message: 'Single sign-on is already set up. Update it instead.' })
        }
        const created = await ssoProviderStore.insert({ executor: tx, id: ctx.ids.newId(), platformId, status: 'ENABLED', saml })
        await platformStore.writeLiveSaml({ executor: tx, platformId, saml })
        return created
    })
    ctx.log.info('SAML single sign-on connected', { platformId })
    ctx.events.emitApplicationEvent({ action: 'sso.saml.connected', data: {}, actor: { request } })
    return ssoProviderStore.summaryOf({ provider })
}

async function update({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<SsoProviderSummary> {
    const platformId = values.platformOf({ request })
    const id = request.params.id ?? ''
    const parsed = UpdateBody.safeParse(request.body)
    if (!parsed.success) {
        throw ssoErrors.invalidRequest({ message: 'Nothing to update.' })
    }
    const newSaml = parsed.data.config
    if (newSaml !== undefined) {
        await samlConfig.assertUsable({ saml: newSaml, outbound: ctx.outbound, cache: ctx.cache })
    }
    const { provider, action } = await ctx.database.transaction(async (tx) => {
        const platform = await lockPlatform({ ctx, tx, platformId })
        const current = await ssoProviderStore.findOwn({ executor: tx, platformId, id, lock: true })
        if (current === null) {
            throw ssoErrors.notFound({ entityType: 'sso_provider', entityId: id })
        }
        const status = parsed.data.status ?? current.status
        const saml: LiveSaml = newSaml ?? current.saml
        const turnsOn = status === 'ENABLED' && current.status !== 'ENABLED'
        const turnsOff = status !== 'ENABLED' && current.status === 'ENABLED'
        if (turnsOn) {
            await assertHasVerifiedDomain({ tx, platformId })
        }
        if (turnsOff && !platformStore.hasOtherWorkingMethod({ platform, host: ctx.host })) {
            throw ssoErrors.conflict({ message: ONLY_METHOD_LEFT })
        }
        const updated = await ssoProviderStore.update({ executor: tx, platformId, id, status, saml })
        if (status === 'ENABLED') {
            await platformStore.writeLiveSaml({ executor: tx, platformId, saml })
        }
        if (turnsOff) {
            await platformStore.writeLiveSaml({ executor: tx, platformId, saml: null })
        }
        const replaced = status === 'ENABLED' && !turnsOn && !ssoProviderStore.sameSaml({ left: current.saml, right: saml })
        return { provider: updated, action: samlChangeAction({ turnsOn, turnsOff, replaced }) }
    })
    if (action !== null) {
        ctx.events.emitApplicationEvent({ action, data: {}, actor: { request } })
    }
    return ssoProviderStore.summaryOf({ provider })
}

async function remove({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<void> {
    const platformId = values.platformOf({ request })
    const id = request.params.id ?? ''
    await ctx.database.transaction(async (tx) => {
        const platform = await lockPlatform({ ctx, tx, platformId })
        const current = await ssoProviderStore.findOwn({ executor: tx, platformId, id, lock: true })
        if (current === null) {
            throw ssoErrors.notFound({ entityType: 'sso_provider', entityId: id })
        }
        if (current.status === 'ENABLED') {
            if (!platformStore.hasOtherWorkingMethod({ platform, host: ctx.host })) {
                throw ssoErrors.conflict({ message: ONLY_METHOD_LEFT })
            }
            await platformStore.writeLiveSaml({ executor: tx, platformId, saml: null })
        }
        await ssoProviderStore.remove({ executor: tx, platformId, id })
    })
    ctx.events.emitApplicationEvent({ action: 'sso.saml.removed', data: {}, actor: { request } })
}

function samlChangeAction({ turnsOn, turnsOff, replaced }: { turnsOn: boolean, turnsOff: boolean, replaced: boolean }): string | null {
    if (turnsOn) {
        return 'sso.saml.enabled'
    }
    if (turnsOff) {
        return 'sso.saml.disabled'
    }
    return replaced ? 'sso.saml.replaced' : null
}

async function lockPlatform({ ctx, tx, platformId }: { ctx: ServerContext, tx: SqlExecutor, platformId: string }): Promise<PlatformSignIn> {
    const platform = await platformStore.read({ executor: tx, platformId, lock: true })
    if (platform === null) {
        ctx.log.warn('Platform of an admin request was not found', { platformId })
        throw ssoErrors.notFound({ entityType: 'platform', entityId: platformId })
    }
    return platform
}

async function assertHasVerifiedDomain({ tx, platformId }: { tx: SqlExecutor, platformId: string }): Promise<void> {
    const verified = await emailDomains.verifiedDomains({ executor: tx, platformId })
    if (verified.length === 0) {
        throw ssoErrors.conflict({ message: 'Verify a domain before you turn on single sign-on.' })
    }
}

export const ssoProviders = {
    register,
    followLiveSaml,
}

const CreateBody = z.object({
    protocol: z.literal('SAML'),
    config: SamlSetupBody,
})

const UpdateBody = z.object({
    config: SamlSetupBody.optional(),
    status: z.enum(['ENABLED', 'DISABLED']).optional(),
}).refine((body) => body.config !== undefined || body.status !== undefined)
