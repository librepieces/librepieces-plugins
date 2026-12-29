import { defineServerPlugin, pluginError } from '@librepieces/plugin-sdk/server'
import type { LocalIdentity, PluginRequest, PluginResponse, ServerContext } from '@librepieces/plugin-sdk/server'

export default defineServerPlugin({
    id: 'local-authn',
    register(ctx) {
        const rateLimit = authnRateLimit({ ctx })
        ctx.http.route({
            method: 'POST',
            path: '/authn/local/reset-password',
            mount: 'api',
            access: 'public',
            rateLimit,
            handler: async (request) => resetPassword({ ctx, request }),
        })
        ctx.http.route({
            method: 'POST',
            path: '/authn/local/verify-email',
            mount: 'api',
            access: 'public',
            rateLimit,
            handler: async (request) => verifyEmail({ ctx, request }),
        })
    },
})

async function resetPassword({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
    const body = readResetPasswordBody({ body: request.body })
    await ctx.localAuthn.assertCaptcha({ token: body.captchaToken, request })
    if (!ctx.localAuthn.isValidPassword({ password: body.newPassword })) {
        throw validationError({ message: 'newPassword must be between 8 and 64 characters' })
    }
    const redeemed = await ctx.localAuthn.redeemCode({ identityId: body.identityId, purpose: 'password-reset', code: body.otp })
    if (!redeemed) {
        throw invalidCode()
    }
    const identity = await ctx.localAuthn.setPassword({ identityId: body.identityId, newPassword: body.newPassword })
    emitForEveryPlatform({ ctx, request, identity, action: 'user.password.reset' })
    ctx.log.info('Password reset with an emailed link', { identityId: identity.id })
    return { status: 200 }
}

async function verifyEmail({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<PluginResponse> {
    const body = readVerifyEmailBody({ body: request.body })
    const redeemed = await ctx.localAuthn.redeemCode({ identityId: body.identityId, purpose: 'email-verification', code: body.otp })
    if (!redeemed) {
        throw invalidCode()
    }
    const before = await ctx.localAuthn.findIdentity({ identityId: body.identityId })
    if (before === null) {
        throw invalidCode()
    }
    const identity = await ctx.localAuthn.markEmailVerified({ identityId: body.identityId })
    if (!before.verified) {
        emitForEveryPlatform({ ctx, request, identity, action: 'user.email.verified' })
        ctx.log.info('Email verified with an emailed link', { identityId: identity.id })
    }
    return { status: 200, body: publicIdentity({ identity }) }
}

function emitForEveryPlatform({ ctx, request, identity, action }: { ctx: ServerContext, request: PluginRequest, identity: LocalIdentity, action: AuthnAction }): void {
    for (const user of identity.users) {
        ctx.events.emitApplicationEvent({
            action,
            data: {},
            actor: { platformId: user.platformId, userId: user.userId, request },
        })
    }
}

function publicIdentity({ identity }: { identity: LocalIdentity }): PublicIdentity {
    return {
        id: identity.id,
        created: identity.created,
        updated: identity.updated,
        email: identity.email,
        firstName: identity.firstName,
        lastName: identity.lastName,
        verified: identity.verified,
        provider: identity.provider,
        trackEvents: identity.trackEvents,
        newsLetter: identity.newsLetter,
        imageUrl: identity.imageUrl,
    }
}

function readResetPasswordBody({ body }: { body: unknown }): ResetPasswordBody {
    const record = asRecord({ value: body })
    return {
        identityId: requiredString({ record, key: 'identityId' }),
        otp: requiredString({ record, key: 'otp' }),
        newPassword: requiredString({ record, key: 'newPassword' }),
        captchaToken: optionalString({ record, key: 'captchaToken' }),
    }
}

function readVerifyEmailBody({ body }: { body: unknown }): VerifyEmailBody {
    const record = asRecord({ value: body })
    return {
        identityId: requiredString({ record, key: 'identityId' }),
        otp: requiredString({ record, key: 'otp' }),
    }
}

function asRecord({ value }: { value: unknown }): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw validationError({ message: 'body must be an object' })
    }
    return Object.fromEntries(Object.entries(value))
}

function requiredString({ record, key }: { record: Record<string, unknown>, key: string }): string {
    const value = record[key]
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FIELD_LENGTH) {
        throw validationError({ message: `${key} is required` })
    }
    return value
}

function optionalString({ record, key }: { record: Record<string, unknown>, key: string }): string | null {
    const value = record[key]
    if (value === undefined || value === null) {
        return null
    }
    if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) {
        throw validationError({ message: `${key} must be a string` })
    }
    return value
}

function validationError({ message }: { message: string }): Error {
    return pluginError({ status: 400, code: 'VALIDATION', message })
}

function invalidCode(): Error {
    return pluginError({ status: 410, code: 'INVALID_OTP', message: 'the link is invalid or has expired' })
}

function authnRateLimit({ ctx }: { ctx: ServerContext }): { max: number, timeWindowMs: number } {
    const max = Number.parseInt(ctx.host.env({ name: 'AP_API_RATE_LIMIT_AUTHN_MAX' }) ?? '', 10)
    return {
        max: Number.isFinite(max) && max > 0 ? max : DEFAULT_RATE_LIMIT_MAX,
        timeWindowMs: windowMs({ value: ctx.host.env({ name: 'AP_API_RATE_LIMIT_AUTHN_WINDOW' }) }),
    }
}

function windowMs({ value }: { value: string | undefined }): number {
    const match = /^\s*(\d+)\s*(ms|millisecond|second|minute|hour)?s?\s*$/i.exec(value ?? '')
    if (match === null || match[1] === undefined) {
        return DEFAULT_RATE_LIMIT_WINDOW_MS
    }
    const amount = Number.parseInt(match[1], 10)
    const unit = (match[2] ?? 'ms').toLowerCase()
    const factor = UNIT_MS[unit] ?? 1
    return amount > 0 ? amount * factor : DEFAULT_RATE_LIMIT_WINDOW_MS
}

const MAX_FIELD_LENGTH = 4096
const DEFAULT_RATE_LIMIT_MAX = 50
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
const UNIT_MS: Record<string, number> = {
    ms: 1,
    millisecond: 1,
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
}

type AuthnAction = 'user.password.reset' | 'user.email.verified'

type ResetPasswordBody = {
    identityId: string
    otp: string
    newPassword: string
    captchaToken: string | null
}

type VerifyEmailBody = {
    identityId: string
    otp: string
}

type PublicIdentity = Omit<LocalIdentity, 'users'>
