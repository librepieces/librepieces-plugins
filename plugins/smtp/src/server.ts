import { defineServerPlugin, type PluginRequest, type PluginResponse } from '@librepieces/plugin-sdk/server'
import nodemailer from 'nodemailer'
import { createConfigStore, MIGRATIONS, type SmtpConfig } from './config-store'
import { templates, type RenderedMail } from './templates'

export default defineServerPlugin({
    id: 'smtp',
    register(ctx) {
        const store = createConfigStore({ database: ctx.database, secrets: ctx.secrets })
        ctx.database.migrations(MIGRATIONS)
        ctx.onReady(async () => {
            await store.load()
            ctx.log.info('SMTP settings loaded', { platforms: store.hasAny() ? 'configured' : 'none' })
        })

        ctx.mailer.provide({
            isConfigured: () => store.hasAny(),
            send: async (message) => {
                const config = store.get({ platformId: message.platformId })
                if (config === null) {
                    ctx.log.warn('No SMTP settings for this platform, email not sent', { kind: message.kind })
                    return
                }
                await deliver({ config, to: message.to.email, mail: templates.render({ message }) })
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/config',
            access: 'platform-admin',
            handler: async (request) => {
                const config = store.get({ platformId: platformOf({ request }) })
                return { body: config === null || config.platformId !== platformOf({ request }) ? { configured: false } : publicView({ config }) }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/config',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformOf({ request })
                const parsed = parseConfig({ body: request.body })
                if (typeof parsed === 'string') {
                    return badRequest({ message: parsed })
                }
                const current = store.get({ platformId })
                const keepPassword = parsed.password === undefined && current !== null && current.platformId === platformId
                const config: SmtpConfig = {
                    ...parsed,
                    platformId,
                    password: keepPassword ? current.password : parsed.password ?? null,
                }
                await store.save({ config })
                return { body: publicView({ config }) }
            },
        })

        ctx.http.route({
            method: 'DELETE',
            path: '/config',
            access: 'platform-admin',
            handler: async (request) => {
                await store.remove({ platformId: platformOf({ request }) })
                return { status: 204 }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/test',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformOf({ request })
                const config = store.get({ platformId })
                const to = isRecord(request.body) && typeof request.body.to === 'string' ? request.body.to.trim() : ''
                if (config === null || config.platformId !== platformId) {
                    return badRequest({ message: 'Save the SMTP settings first' })
                }
                if (!EMAIL.test(to)) {
                    return badRequest({ message: 'Enter a valid email address' })
                }
                try {
                    await deliver({ config, to, mail: templates.test() })
                }
                catch (error) {
                    return badRequest({ message: error instanceof Error ? error.message : 'The SMTP server refused the email' })
                }
                return { body: { sent: true } }
            },
        })
    },
})

async function deliver({ config, to, mail }: { config: SmtpConfig, to: string, mail: RenderedMail }): Promise<void> {
    const transport = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.username === null ? undefined : { user: config.username, pass: config.password ?? '' },
    })
    await transport.sendMail({
        from: { name: config.senderName, address: config.senderEmail },
        to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
    })
}

function platformOf({ request }: { request: PluginRequest }): string {
    if (request.principal === null) {
        throw new Error('A platform admin route ran without a principal')
    }
    return request.principal.platformId
}

function parseConfig({ body }: { body: unknown }): ParsedConfig | string {
    if (!isRecord(body)) {
        return 'Invalid request'
    }
    const { host, port, secure, username, password, senderEmail, senderName } = body
    if (typeof host !== 'string' || host.trim().length === 0) {
        return 'Enter the SMTP host'
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        return 'Enter a port between 1 and 65535'
    }
    if (typeof senderEmail !== 'string' || !EMAIL.test(senderEmail.trim())) {
        return 'Enter a valid sender email'
    }
    if (typeof senderName !== 'string' || senderName.trim().length === 0) {
        return 'Enter the sender name'
    }
    return {
        host: host.trim(),
        port,
        secure: secure === true,
        username: typeof username === 'string' && username.trim().length > 0 ? username.trim() : null,
        password: typeof password === 'string' && password.length > 0 ? password : undefined,
        senderEmail: senderEmail.trim(),
        senderName: senderName.trim(),
    }
}

function publicView({ config }: { config: SmtpConfig }) {
    return {
        configured: true,
        host: config.host,
        port: config.port,
        secure: config.secure,
        username: config.username,
        hasPassword: config.password !== null,
        senderEmail: config.senderEmail,
        senderName: config.senderName,
    }
}

function badRequest({ message }: { message: string }): PluginResponse {
    return { status: 400, body: { message } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type ParsedConfig = Omit<SmtpConfig, 'platformId' | 'password'> & { password: string | undefined }
