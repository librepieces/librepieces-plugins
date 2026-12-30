import { AgentHandlers, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { conversations } from './conversations'
import { db } from './db'
import { gates } from './gates'
import { http } from './http'

export const agentEmail = {
    enabled({ ctx }: { ctx: ServerContext }): boolean {
        return ctx.mailer.isConfigured()
    },

    handlers({ ctx }: { ctx: ServerContext }): Pick<AgentHandlers, 'sendEmail'> {
        return {
            sendEmail: async (input) => {
                const conversation = await conversations.findById({ tx: ctx.database, id: input.conversationId, lock: false })
                if (conversation === null || db.str(conversation, 'platformId') !== input.platformId || db.str(conversation, 'userId') !== input.userId) {
                    throw http.notFound({ entityType: 'agent_conversation', id: input.conversationId })
                }
                if (!ctx.mailer.isConfigured()) {
                    return { sent: false, message: 'Not sent: email is not set up on this server. Ask a platform admin to configure SMTP.' }
                }
                const request = EmailRequest.safeParse({ to: input.to.map((address) => address.trim()), subject: input.subject.replace(LINE_BREAKS, ' '), body: input.body })
                if (!request.success) {
                    return { sent: false, message: `Not sent: ${request.error.issues[0]?.message ?? 'invalid email'}.` }
                }
                const sender = await senderOf({ ctx, platformId: input.platformId, userId: input.userId })
                const recipients = [...new Set(request.data.to.map((address) => address.trim().toLowerCase()))]
                const external = recipients.filter((address) => address !== sender.email.toLowerCase())
                if (external.length > 0 && !(await approvedByUser({ ctx, gateId: input.gateId, conversationId: input.conversationId, userId: input.userId, recipients }))) {
                    return { sent: false, message: 'Not sent: emailing anyone but the user needs their approval in the chat first.', blockedRecipients: external }
                }
                const quota = await takeQuota({ ctx, userId: input.userId, count: recipients.length })
                if (!quota) {
                    return { sent: false, message: `Not sent: the hourly limit of ${MAX_EMAILS_PER_HOUR} emails from the chat was reached. Try again later.` }
                }
                const text = `${request.data.body}\n\n—\nSent by ${sender.name} (${sender.email}) through the AI assistant.`
                const failed = (await Promise.all(recipients.map(async (email) => {
                    try {
                        await ctx.mailer.send({ kind: 'custom', platformId: input.platformId, to: { email, firstName: null }, subject: request.data.subject, text, html: null, replyTo: { email: sender.email, name: sender.name } })
                        return null
                    }
                    catch (error) {
                        ctx.log.warn('Could not send a chat email', { conversationId: input.conversationId, error: error instanceof Error ? error.message : String(error) })
                        return email
                    }
                }))).flatMap((email) => email === null ? [] : [email])
                if (failed.length === recipients.length) {
                    return { sent: false, message: 'Not sent: the mail server refused the message.' }
                }
                const sentTo = recipients.filter((email) => !failed.includes(email))
                return { sent: true, message: `Email sent to ${sentTo.join(', ')}.${failed.length > 0 ? ` Could not reach ${failed.join(', ')}.` : ''}` }
            },
        }
    },
}

async function approvedByUser({ ctx, gateId, conversationId, userId, recipients }: { ctx: ServerContext, gateId: string | undefined, conversationId: string, userId: string, recipients: string[] }): Promise<boolean> {
    if (gateId === undefined) {
        return false
    }
    const gate = await gates.consumeApproval({ cache: ctx.cache, gateId })
    if (gate === null || gate.toolName !== 'ap_send_email' || gate.conversationId !== conversationId || gate.userId !== userId) {
        return false
    }
    const approved = ApprovedInput.safeParse(gate.toolInput)
    if (!approved.success) {
        return false
    }
    const approvedSet = new Set(approved.data.to.map((address) => address.trim().toLowerCase()))
    return recipients.every((address) => approvedSet.has(address))
}

async function takeQuota({ ctx, userId, count }: { ctx: ServerContext, userId: string, count: number }): Promise<boolean> {
    const key = `email-quota:${userId}:${Math.floor(Date.now() / HOUR_MS)}`
    const used = Number(await ctx.cache.get({ key }) ?? '0')
    if (used + count > MAX_EMAILS_PER_HOUR) {
        return false
    }
    await ctx.cache.set({ key, value: String(used + count), ttlSeconds: HOUR_MS / 1_000 })
    return true
}

async function senderOf({ ctx, platformId, userId }: { ctx: ServerContext, platformId: string, userId: string }): Promise<{ name: string, email: string }> {
    const [row] = await ctx.database.query({
        sql: 'SELECT ui."email", ui."firstName", ui."lastName" FROM "user" u JOIN "user_identity" ui ON ui."id" = u."identityId" WHERE u."id" = $1 AND u."platformId" = $2',
        params: [userId, platformId],
    })
    if (row === undefined) {
        throw http.notFound({ entityType: 'user', id: userId })
    }
    const name = `${db.str(row, 'firstName')} ${db.str(row, 'lastName')}`.trim()
    return { name: name.length > 0 ? name : db.str(row, 'email'), email: db.str(row, 'email') }
}

const MAX_EMAILS_PER_HOUR = 30
const LINE_BREAKS = /[\r\n]+/g
const MAX_RECIPIENTS = 20
const HOUR_MS = 60 * 60 * 1_000

const EmailRequest = z.object({
    to: z.array(z.email('one of the recipients is not an email address')).min(1, 'there is no recipient').max(MAX_RECIPIENTS, `at most ${MAX_RECIPIENTS} recipients`),
    subject: z.string().trim().min(1, 'the subject is empty').max(300, 'the subject is too long'),
    body: z.string().min(1, 'the body is empty').max(50_000, 'the body is too long'),
})

const ApprovedInput = z.object({
    to: z.array(z.string()),
})
