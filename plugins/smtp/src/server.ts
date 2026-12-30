import { BrandedMailMessage, defineServerPlugin } from '@librepieces/plugin-sdk/server'
import nodemailer from 'nodemailer'
import { templates } from './templates'

export default defineServerPlugin({
    id: 'smtp',
    register(ctx) {
        const settings = readSettings({ env: process.env })
        if (settings === null) {
            ctx.log.info('AP_SMTP_HOST, AP_SMTP_PORT, AP_SMTP_USERNAME and AP_SMTP_PASSWORD are not all set, emails are not sent')
            return
        }
        const transport = nodemailer.createTransport({
            host: settings.host,
            port: settings.port,
            secure: settings.port === SMTPS_PORT,
            auth: { user: settings.username, pass: settings.password },
            tls: { rejectUnauthorized: settings.rejectUnauthorized },
        })
        ctx.mailer.provide({
            isConfigured: () => true,
            send: async (message) => {
                const mail = templates.render({ message })
                await transport.sendMail({
                    from: settings.senderName === null ? settings.senderEmail : { name: settings.senderName, address: settings.senderEmail },
                    to: message.to.email,
                    subject: mail.subject,
                    text: mail.text,
                    html: mail.html,
                    ...replyToOf({ message }),
                })
            },
        })
        ctx.log.info('SMTP mailer ready', { host: settings.host, port: settings.port })
    },
})

function replyToOf({ message }: { message: BrandedMailMessage }): { replyTo?: string | { name: string, address: string } } {
    if (message.kind !== 'custom' || message.replyTo === undefined || message.replyTo === null) {
        return {}
    }
    const { email, name } = message.replyTo
    return { replyTo: name === null || name.trim().length === 0 ? email : { name, address: email } }
}

function readSettings({ env }: { env: NodeJS.ProcessEnv }): SmtpSettings | null {
    const host = nonEmpty({ value: env.AP_SMTP_HOST })
    const port = Number(env.AP_SMTP_PORT)
    const username = nonEmpty({ value: env.AP_SMTP_USERNAME })
    const password = nonEmpty({ value: env.AP_SMTP_PASSWORD })
    if (host === null || username === null || password === null || !Number.isInteger(port) || port <= 0) {
        return null
    }
    return {
        host,
        port,
        username,
        password,
        senderEmail: nonEmpty({ value: env.AP_SMTP_SENDER_EMAIL }) ?? username,
        senderName: nonEmpty({ value: env.AP_SMTP_SENDER_NAME }),
        rejectUnauthorized: env.AP_SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
    }
}

function nonEmpty({ value }: { value: string | undefined }): string | null {
    return value === undefined || value.trim().length === 0 ? null : value.trim()
}

const SMTPS_PORT = 465

type SmtpSettings = {
    host: string
    port: number
    username: string
    password: string
    senderEmail: string
    senderName: string | null
    rejectUnauthorized: boolean
}
