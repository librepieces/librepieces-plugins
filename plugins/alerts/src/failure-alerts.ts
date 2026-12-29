import type { HostEvents, MailRecipient, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { rows } from './rows'

function migrations(): { id: string, up: string }[] {
    return [
        {
            id: '0001-daily-table',
            up: `CREATE TABLE IF NOT EXISTS "${DAILY_TABLE}" (
                "projectId" varchar(21) NOT NULL,
                "platformId" varchar(21) NOT NULL,
                "flowId" varchar(21) NOT NULL,
                "day" varchar(10) NOT NULL,
                "failures" integer NOT NULL DEFAULT 0,
                "firstSentAt" timestamp with time zone NULL,
                "digestSentAt" timestamp with time zone NULL,
                "created" timestamp with time zone NOT NULL DEFAULT now(),
                CONSTRAINT "${DAILY_TABLE}_pkey" PRIMARY KEY ("projectId", "flowId", "day")
            )`,
        },
        {
            id: '0002-daily-day-index',
            up: `CREATE INDEX IF NOT EXISTS "idx_${DAILY_TABLE}_day" ON "${DAILY_TABLE}" ("day")`,
        },
    ]
}

async function onRunFailed({ ctx, event }: { ctx: ServerContext, event: HostEvents['flow-run.failed'] }): Promise<void> {
    const day = utcDay({ value: event.created })
    const counted = await ctx.database.query({
        sql: `INSERT INTO "${DAILY_TABLE}" ("projectId", "platformId", "flowId", "day", "failures")
            VALUES ($1, $2, $3, $4, 1)
            ON CONFLICT ("projectId", "flowId", "day") DO UPDATE SET "failures" = "${DAILY_TABLE}"."failures" + 1
            RETURNING "failures"`,
        params: [event.projectId, event.platformId, event.flowId, day],
    })
    const first = counted[0]
    if (first === undefined || rows.integer({ row: first, key: 'failures' }) !== 1) {
        return
    }
    sendFirstAlert({ ctx, event, day }).catch((error: unknown) => ctx.log.error('Failed to send the flow failure alert', { error: String(error), projectId: event.projectId, flowId: event.flowId }))
}

async function sendDigests({ ctx }: { ctx: ServerContext }): Promise<void> {
    const today = utcDay({ value: new Date().toISOString() })
    await ctx.database.query({
        sql: `DELETE FROM "${DAILY_TABLE}" WHERE "day" < $1`,
        params: [utcDay({ value: new Date(Date.now() - RETENTION_DAYS * DAY_MS).toISOString() })],
    })
    if (!ctx.mailer.isConfigured()) {
        return
    }
    const claimed = await ctx.database.query({
        sql: `WITH claimed AS (
                UPDATE "${DAILY_TABLE}" SET "digestSentAt" = now()
                WHERE "day" < $1 AND "failures" > 1 AND "digestSentAt" IS NULL
                RETURNING "projectId", "platformId", "flowId", "day", "failures"
            )
            SELECT "projectId", "platformId", "flowId", "day", "failures" FROM claimed`,
        params: [today],
    })
    const groups = groupByProjectDay({ claimed })
    for (const group of groups) {
        const result = await settle({ work: () => sendProjectDigest({ ctx, group }) })
        if (result !== null) {
            ctx.log.error('Failed to send the daily flow failures summary', { error: result, projectId: group.projectId, day: group.day })
        }
    }
}

async function sendFirstAlert({ ctx, event, day }: { ctx: ServerContext, event: HostEvents['flow-run.failed'], day: string }): Promise<void> {
    if (!ctx.mailer.isConfigured()) {
        return
    }
    const project = await findProject({ ctx, projectId: event.projectId, platformId: event.platformId })
    if (project === null) {
        return
    }
    const receivers = await projectReceivers({ ctx, projectId: event.projectId })
    const owners = project.notifyFlowOwnerOnFailure ? await flowOwners({ ctx, projectId: event.projectId, flowIdsSql: '$2', params: [event.flowId] }) : []
    const recipients = uniqueRecipients({ list: [...receivers, ...owners.map((owner) => owner.recipient)] })
    if (recipients.length === 0) {
        return
    }
    const flowName = await flowVersionName({ ctx, flowId: event.flowId, flowVersionId: event.flowVersionId })
    const runLink = ctx.host.frontendUrl({ path: `/projects/${event.projectId}/runs/${event.flowRunId}` })
    const failures = await Promise.all(recipients.map(async (to) => settle({
        work: () => ctx.mailer.send({
            kind: 'flow-run-failed',
            platformId: event.platformId,
            to,
            projectName: project.displayName,
            flowName,
            stepName: event.failedStep.displayName.length > 0 ? event.failedStep.displayName : event.failedStep.name,
            errorMessage: readableError({ message: event.failedStep.message }),
            runLink,
        }),
    })))
    failures.filter((failure) => failure !== null).forEach((failure) => ctx.log.warn('Flow failure alert not delivered', { error: failure, projectId: event.projectId }))
    await ctx.database.query({
        sql: `UPDATE "${DAILY_TABLE}" SET "firstSentAt" = now() WHERE "projectId" = $1 AND "flowId" = $2 AND "day" = $3`,
        params: [event.projectId, event.flowId, day],
    })
}

function readableError({ message }: { message: string | null }): string | null {
    if (message === null) {
        return null
    }
    const parsed = parseJson({ text: message })
    if (rows.isRecord(parsed) && typeof parsed.message === 'string') {
        return parsed.message.slice(0, MAX_ERROR_LENGTH)
    }
    if (!message.startsWith(SERIALIZED_ERROR_PREFIX)) {
        return message.slice(0, MAX_ERROR_LENGTH)
    }
    const quoted = SERIALIZED_MESSAGE.exec(message)?.[1]
    const unquoted = quoted === undefined ? null : parseJson({ text: `"${quoted}"` })
    return typeof unquoted === 'string' ? unquoted.slice(0, MAX_ERROR_LENGTH) : UNREADABLE_ERROR
}

function parseJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

async function sendProjectDigest({ ctx, group }: { ctx: ServerContext, group: DigestGroup }): Promise<void> {
    const project = await findProject({ ctx, projectId: group.projectId, platformId: group.platformId })
    if (project === null) {
        return
    }
    const flowIdsSql = `SELECT "flowId" FROM "${DAILY_TABLE}" WHERE "projectId" = $1 AND "day" = $2 AND "failures" > 1`
    const names = await latestFlowNames({ ctx, projectId: group.projectId, flowIdsSql, params: [group.day] })
    const items = group.flows.map((flow) => ({
        flowId: flow.flowId,
        flowName: names.get(flow.flowId) ?? flow.flowId,
        failures: flow.failures - 1,
        link: ctx.host.frontendUrl({ path: `/projects/${group.projectId}/runs?flowId=${encodeURIComponent(flow.flowId)}` }),
    }))
    const receivers = await projectReceivers({ ctx, projectId: group.projectId })
    const owners = project.notifyFlowOwnerOnFailure ? await flowOwners({ ctx, projectId: group.projectId, flowIdsSql, params: [group.day] }) : []
    const mails = digestMails({ receivers, owners, items })
    const failures = await Promise.all(mails.map(async (mail) => settle({
        work: () => ctx.mailer.send({
            kind: 'flow-failures-digest',
            platformId: group.platformId,
            to: mail.to,
            projectName: project.displayName,
            day: group.day,
            items: mail.items.map((item) => ({ flowName: item.flowName, failures: item.failures, link: item.link })),
        }),
    })))
    failures.filter((failure) => failure !== null).forEach((failure) => ctx.log.warn('Daily flow failures summary not delivered', { error: failure, projectId: group.projectId }))
}

function digestMails({ receivers, owners, items }: { receivers: MailRecipient[], owners: FlowOwner[], items: DigestItem[] }): { to: MailRecipient, items: DigestItem[] }[] {
    const forReceivers = receivers.map((to) => ({ to, items }))
    const forOwners = owners.map((owner) => ({ to: owner.recipient, items: items.filter((item) => item.flowId === owner.flowId) }))
    const merged = [...forReceivers, ...forOwners].reduce<Map<string, { to: MailRecipient, items: DigestItem[] }>>((acc, entry) => {
        const key = entry.to.email.toLowerCase()
        const existing = acc.get(key)
        const combined = existing === undefined
            ? entry
            : { to: existing.to.firstName === null ? entry.to : existing.to, items: uniqueItems({ items: [...existing.items, ...entry.items] }) }
        return new Map([...acc, [key, combined]])
    }, new Map())
    return [...merged.values()].filter((mail) => mail.items.length > 0)
}

function uniqueItems({ items }: { items: DigestItem[] }): DigestItem[] {
    return items.filter((item, index) => items.findIndex((other) => other.flowId === item.flowId) === index)
}

function uniqueRecipients({ list }: { list: MailRecipient[] }): MailRecipient[] {
    const byEmail = list.reduce<Map<string, MailRecipient>>((acc, recipient) => {
        const key = recipient.email.toLowerCase()
        const existing = acc.get(key)
        return existing !== undefined && existing.firstName !== null ? acc : new Map([...acc, [key, recipient]])
    }, new Map())
    return [...byEmail.values()]
}

function groupByProjectDay({ claimed }: { claimed: Row[] }): DigestGroup[] {
    const grouped = claimed.reduce<Map<string, DigestGroup>>((acc, row) => {
        const projectId = rows.text({ row, key: 'projectId' })
        const day = rows.text({ row, key: 'day' })
        const key = `${projectId}:${day}`
        const flow = { flowId: rows.text({ row, key: 'flowId' }), failures: rows.integer({ row, key: 'failures' }) }
        const existing = acc.get(key)
        const group = existing === undefined
            ? { projectId, platformId: rows.text({ row, key: 'platformId' }), day, flows: [flow] }
            : { ...existing, flows: [...existing.flows, flow] }
        return new Map([...acc, [key, group]])
    }, new Map())
    return [...grouped.values()]
}

async function findProject({ ctx, projectId, platformId }: { ctx: ServerContext, projectId: string, platformId: string }): Promise<ProjectInfo | null> {
    const found = await ctx.database.query({
        sql: `SELECT "displayName", "notifyFlowOwnerOnFailure" FROM "project" WHERE "id" = $1 AND "platformId" = $2 AND "deleted" IS NULL`,
        params: [projectId, platformId],
    })
    const row = found[0]
    if (row === undefined) {
        return null
    }
    return { displayName: rows.text({ row, key: 'displayName' }), notifyFlowOwnerOnFailure: rows.bool({ row, key: 'notifyFlowOwnerOnFailure' }) }
}

async function projectReceivers({ ctx, projectId }: { ctx: ServerContext, projectId: string }): Promise<MailRecipient[]> {
    const found = await ctx.database.query({
        sql: `SELECT "receiver" FROM "alert" WHERE "projectId" = $1 AND "channel" = 'EMAIL' ORDER BY "created" ASC`,
        params: [projectId],
    })
    return found.map((row) => ({ email: rows.text({ row, key: 'receiver' }), firstName: null })).filter((recipient) => recipient.email.length > 0)
}

async function flowOwners({ ctx, projectId, flowIdsSql, params }: { ctx: ServerContext, projectId: string, flowIdsSql: string, params: string[] }): Promise<FlowOwner[]> {
    const found = await ctx.database.query({
        sql: `SELECT f."id" AS "flowId", ui."email", ui."firstName" FROM "flow" f
            JOIN "user" u ON u."id" = f."ownerId"
            JOIN "user_identity" ui ON ui."id" = u."identityId"
            WHERE f."projectId" = $1 AND f."id" IN (${flowIdsSql})`,
        params: [projectId, ...params],
    })
    return found
        .map((row) => ({ flowId: rows.text({ row, key: 'flowId' }), recipient: { email: rows.text({ row, key: 'email' }), firstName: rows.nullableText({ row, key: 'firstName' }) } }))
        .filter((owner) => owner.recipient.email.length > 0)
}

async function flowVersionName({ ctx, flowId, flowVersionId }: { ctx: ServerContext, flowId: string, flowVersionId: string }): Promise<string> {
    const found = await ctx.database.query({
        sql: `SELECT "displayName" FROM "flow_version" WHERE "id" = $1 AND "flowId" = $2`,
        params: [flowVersionId, flowId],
    })
    const row = found[0]
    return row === undefined ? flowId : rows.text({ row, key: 'displayName' })
}

async function latestFlowNames({ ctx, projectId, flowIdsSql, params }: { ctx: ServerContext, projectId: string, flowIdsSql: string, params: string[] }): Promise<Map<string, string>> {
    const found = await ctx.database.query({
        sql: `SELECT DISTINCT ON (fv."flowId") fv."flowId", fv."displayName" FROM "flow_version" fv
            JOIN "flow" f ON f."id" = fv."flowId"
            WHERE f."projectId" = $1 AND fv."flowId" IN (${flowIdsSql})
            ORDER BY fv."flowId", fv."created" DESC`,
        params: [projectId, ...params],
    })
    return new Map(found.map((row) => [rows.text({ row, key: 'flowId' }), rows.text({ row, key: 'displayName' })]))
}

async function settle({ work }: { work: () => Promise<void> }): Promise<string | null> {
    try {
        await work()
        return null
    }
    catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

function utcDay({ value }: { value: string }): string {
    const date = new Date(value)
    return (Number.isNaN(date.getTime()) ? new Date() : date).toISOString().slice(0, 10)
}

const DAILY_TABLE = 'librepieces_alerts_daily'
const RETENTION_DAYS = 7
const MAX_ERROR_LENGTH = 1000
const SERIALIZED_ERROR_PREFIX = '{"__apErrorVersion"'
const SERIALIZED_MESSAGE = /"message":"((?:[^"\\]|\\.)*)"/
const UNREADABLE_ERROR = 'The step failed. Open the run to see the error.'
const DAY_MS = 24 * 60 * 60 * 1000

export const failureAlerts = { migrations, onRunFailed, sendDigests }

type ProjectInfo = {
    displayName: string
    notifyFlowOwnerOnFailure: boolean
}

type FlowOwner = {
    flowId: string
    recipient: MailRecipient
}

type DigestItem = {
    flowId: string
    flowName: string
    failures: number
    link: string
}

type DigestGroup = {
    projectId: string
    platformId: string
    day: string
    flows: { flowId: string, failures: number }[]
}
