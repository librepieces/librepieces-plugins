import { pluginError, PluginRoute, ProjectContentOperation, PublishApprovalGate, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { common, IsoDate, ScopedPrincipal } from './common'

export function flowApprovals({ ctx }: { ctx: ServerContext }): FlowApprovals {
    const hasPermission = async ({ principal, permission }: { principal: ScopedPrincipal, permission: string }): Promise<boolean> => {
        try {
            await ctx.access.assertProjectPermission({ principal, projectId: principal.projectId, permission })
            return true
        }
        catch {
            return false
        }
    }

    const findRequest = async ({ id, projectId }: { id: string, projectId: string }): Promise<ApprovalRecord> => {
        const rows = await ctx.database.query({ sql: `${SELECT_REQUESTS} WHERE r."id" = $1 AND r."projectId" = $2`, params: [id, projectId] })
        if (rows.length === 0) {
            throw common.notFound({ entityType: 'flow_approval_request', entityId: id })
        }
        return toRecord({ row: RequestRow.parse(rows[0]) })
    }

    const claimPending = async ({ id, projectId, state, approverId, reason }: { id: string, projectId: string, state: 'APPROVED' | 'REJECTED', approverId: string | null, reason: string | null }): Promise<void> => {
        const rows = await ctx.database.query({
            sql: `UPDATE "flow_approval_request" SET "state" = $3, "approverId" = $4, "decidedAt" = now(), "rejectionReason" = $5, "updated" = now()
                  WHERE "id" = $1 AND "projectId" = $2 AND "state" = 'PENDING' RETURNING "id"`,
            params: [id, projectId, state, approverId, reason],
        })
        if (rows.length === 0) {
            throw notPending({ id })
        }
    }

    const requiresApproval = async ({ platformId, projectId, userId }: { platformId: string, projectId: string, userId: string | null }): Promise<boolean> => {
        const rows = await ctx.database.query({ sql: 'SELECT "sensitive" FROM "project" WHERE "id" = $1 AND "platformId" = $2', params: [projectId, platformId] })
        const sensitive = rows[0]?.sensitive === true
        if (!sensitive) {
            return false
        }
        if (userId === null) {
            return true
        }
        const approver = await hasPermission({ principal: { kind: 'user', id: userId, userId, platformId, projectId }, permission: APPROVER_PERMISSION })
        return !approver
    }

    const assertCanDeleteFlows = async ({ principal, operations }: { principal: ScopedPrincipal, operations: ProjectContentOperation[] }): Promise<void> => {
        const deletedFlows = operations.flatMap((operation) => (operation.kind === 'flow' && operation.op === 'delete' ? [operation.externalId] : []))
        if (deletedFlows.length === 0) {
            return
        }
        if (await requiresApproval({ platformId: principal.platformId, projectId: principal.projectId, userId: principal.userId })) {
            throw pluginError({
                status: 403,
                code: 'PERMISSION_DENIED',
                params: {
                    message: 'This project requires approval for flow changes. Deleting flows needs a user who can approve flows; deselect the deleted flows or ask an approver to apply this release',
                    projectId: principal.projectId,
                    flowExternalIds: deletedFlows,
                },
            })
        }
    }

    const gate: PublishApprovalGate = {
        needsApproval: async ({ platformId, projectId, userId }) => requiresApproval({ platformId, projectId, userId }),
        submit: async ({ platformId, projectId, flowId, flowVersionId, userId, requestedStatus }) => {
            const approvalRequestId = ctx.ids.newId()
            await ctx.database.transaction(async (tx) => {
                await tx.query({ sql: 'DELETE FROM "flow_approval_request" WHERE "flowId" = $1 AND "projectId" = $2 AND "state" = \'PENDING\'', params: [flowId, projectId] })
                await tx.query({
                    sql: `INSERT INTO "flow_approval_request" ("id", "created", "updated", "flowVersionId", "flowId", "projectId", "platformId", "submitterId", "submittedAt", "state", "requestedStatus")
                          VALUES ($1, now(), now(), $2, $3, $4, $5, $6, now(), 'PENDING', $7)`,
                    params: [approvalRequestId, flowVersionId, flowId, projectId, platformId, userId, requestedStatus],
                })
            })
            ctx.log.info('Flow publish submitted for approval', { projectId, flowId, flowVersionId })
            const submitted = await findRequest({ id: approvalRequestId, projectId })
            ctx.events.emitApplicationEvent({ action: 'flow.approval.requested', data: approvalEventData({ record: submitted }), actor: { platformId, projectId, userId } })
        },
    }

    const routes: PluginRoute[] = [
        {
            method: 'GET',
            path: '/flow-approval-requests',
            mount: 'api',
            access: { project: { permission: 'READ_FLOW', from: { query: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const query = common.parse({ schema: ListQuery, value: request.query })
                const limit = query.limit ?? DEFAULT_LIMIT
                const offset = common.decodeCursor({ cursor: query.cursor })
                const rows = await ctx.database.query({
                    sql: `${SELECT_REQUESTS} WHERE r."projectId" = $1 AND ($2::varchar IS NULL OR r."state" = $2) AND ($3::varchar IS NULL OR r."flowVersionId" = $3)
                          ORDER BY r."created" DESC, r."id" DESC LIMIT $4 OFFSET $5`,
                    params: [principal.projectId, query.state ?? null, query.flowVersionId ?? null, limit + 1, offset],
                })
                const records = rows.map((row) => toRecord({ row: RequestRow.parse(row) }))
                return {
                    body: {
                        data: records.slice(0, limit),
                        next: records.length > limit ? common.encodeCursor({ offset: offset + limit }) : null,
                        previous: offset > 0 ? common.encodeCursor({ offset: Math.max(offset - limit, 0) }) : null,
                    },
                }
            },
        },
        {
            method: 'POST',
            path: '/flow-approval-requests/:id/approve',
            mount: 'api',
            access: { project: { permission: APPROVER_PERMISSION, from: { table: 'flow_approval_request', param: 'id' } } },
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const id = request.params.id ?? ''
                const pending = await findRequest({ id, projectId: principal.projectId })
                await claimPending({ id, projectId: principal.projectId, state: 'APPROVED', approverId: principal.userId, reason: null })
                const published = await ctx.projects.publishVersion({
                    projectId: principal.projectId,
                    flowId: pending.flowId,
                    flowVersionId: pending.flowVersionId,
                    userId: principal.userId,
                    status: pending.requestedStatus,
                }).then(() => null, (error: unknown) => error)
                if (published !== null) {
                    await ctx.database.query({
                        sql: 'UPDATE "flow_approval_request" SET "state" = \'PENDING\', "approverId" = NULL, "decidedAt" = NULL, "updated" = now() WHERE "id" = $1 AND "projectId" = $2',
                        params: [id, principal.projectId],
                    })
                    throw published
                }
                ctx.log.info('Flow approval granted', { projectId: principal.projectId, flowId: pending.flowId, requestId: id })
                ctx.events.emitApplicationEvent({ action: 'flow.approval.granted', data: approvalEventData({ record: pending }), actor: { request } })
                return { body: await findRequest({ id, projectId: principal.projectId }) }
            },
        },
        {
            method: 'POST',
            path: '/flow-approval-requests/:id/reject',
            mount: 'api',
            access: { project: { permission: APPROVER_PERMISSION, from: { table: 'flow_approval_request', param: 'id' } } },
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const id = request.params.id ?? ''
                const body = common.parse({ schema: RejectBody, value: request.body ?? {} })
                const pending = await findRequest({ id, projectId: principal.projectId })
                await claimPending({ id, projectId: principal.projectId, state: 'REJECTED', approverId: principal.userId, reason: body.reason ?? null })
                await ctx.projects.unlockVersion({ projectId: principal.projectId, flowId: pending.flowId, flowVersionId: pending.flowVersionId })
                ctx.log.info('Flow approval rejected', { projectId: principal.projectId, flowId: pending.flowId, requestId: id })
                ctx.events.emitApplicationEvent({ action: 'flow.approval.rejected', data: { ...approvalEventData({ record: pending }), rejectionReason: body.reason ?? null }, actor: { request } })
                return { body: await findRequest({ id, projectId: principal.projectId }) }
            },
        },
        {
            method: 'POST',
            path: '/flow-approval-requests/:id/withdraw',
            mount: 'api',
            access: { project: { permission: 'WRITE_FLOW', from: { table: 'flow_approval_request', param: 'id' } } },
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const id = request.params.id ?? ''
                const pending = await findRequest({ id, projectId: principal.projectId })
                const isSubmitter = pending.submitterId !== null && pending.submitterId === principal.userId
                if (!isSubmitter && !await hasPermission({ principal, permission: APPROVER_PERMISSION })) {
                    throw pluginError({ status: 403, code: 'PERMISSION_DENIED', params: { message: 'Only the submitter or an approver can withdraw this request' } })
                }
                const rows = await ctx.database.query({
                    sql: 'DELETE FROM "flow_approval_request" WHERE "id" = $1 AND "projectId" = $2 AND "state" = \'PENDING\' RETURNING "id"',
                    params: [id, principal.projectId],
                })
                if (rows.length === 0) {
                    throw notPending({ id })
                }
                await ctx.projects.unlockVersion({ projectId: principal.projectId, flowId: pending.flowId, flowVersionId: pending.flowVersionId })
                ctx.log.info('Flow approval withdrawn', { projectId: principal.projectId, flowId: pending.flowId, requestId: id })
                ctx.events.emitApplicationEvent({ action: 'flow.approval.withdrawn', data: approvalEventData({ record: pending }), actor: { request } })
                return { status: 200 }
            },
        },
    ]

    return { gate, routes, assertCanDeleteFlows }
}

function approvalEventData({ record }: { record: ApprovalRecord }): Record<string, unknown> {
    return {
        approvalRequestId: record.id,
        flowId: record.flowId,
        flowVersionId: record.flowVersionId,
        ...(record.flowVersion === undefined ? {} : { flowDisplayName: record.flowVersion.displayName }),
    }
}

function notPending({ id }: { id: string }): Error {
    return pluginError({ status: 409, code: 'FLOW_OPERATION_INVALID', params: { message: 'The approval request is no longer pending', entityId: id } })
}

function toRecord({ row }: { row: RequestRow }): ApprovalRecord {
    return {
        id: row.id,
        created: row.created,
        updated: row.updated,
        flowId: row.flowId,
        flowVersionId: row.flowVersionId,
        projectId: row.projectId,
        platformId: row.platformId,
        submitterId: row.submitterId,
        submittedAt: row.submittedAt,
        approverId: row.approverId,
        decidedAt: row.decidedAt,
        state: row.state,
        requestedStatus: row.requestedStatus,
        rejectionReason: row.rejectionReason,
        ...(row.versionId === null || row.versionDisplayName === null || row.versionState === null || row.versionCreated === null || row.versionUpdated === null
            ? {}
            : {
                flowVersion: {
                    id: row.versionId,
                    displayName: row.versionDisplayName,
                    flowId: row.flowId,
                    state: row.versionState,
                    created: row.versionCreated,
                    updated: row.versionUpdated,
                },
            }),
    }
}

const APPROVER_PERMISSION = 'PUBLISH_SENSITIVE_FLOW_ACCESS'

const DEFAULT_LIMIT = 10

const State = z.enum(['PENDING', 'APPROVED', 'REJECTED'])

const ListQuery = z.object({
    projectId: z.string().min(1),
    state: State.optional(),
    flowVersionId: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
})

const RejectBody = z.object({
    reason: z.string().max(1000).optional(),
})

const SELECT_REQUESTS = `SELECT r."id", r."created", r."updated", r."flowId", r."flowVersionId", r."projectId", r."platformId", r."submitterId", r."submittedAt",
    r."approverId", r."decidedAt", r."state", r."requestedStatus", r."rejectionReason",
    fv."id" AS "versionId", fv."displayName" AS "versionDisplayName", fv."state" AS "versionState", fv."created" AS "versionCreated", fv."updated" AS "versionUpdated"
    FROM "flow_approval_request" r
    LEFT JOIN "flow_version" fv ON fv."id" = r."flowVersionId"`

const NullableDate = IsoDate.nullable()

const RequestRow = z.object({
    id: z.string(),
    created: IsoDate,
    updated: IsoDate,
    flowId: z.string(),
    flowVersionId: z.string(),
    projectId: z.string(),
    platformId: z.string(),
    submitterId: z.string().nullable(),
    submittedAt: IsoDate,
    approverId: z.string().nullable(),
    decidedAt: NullableDate,
    state: State,
    requestedStatus: z.enum(['ENABLED', 'DISABLED']),
    rejectionReason: z.string().nullable(),
    versionId: z.string().nullable(),
    versionDisplayName: z.string().nullable(),
    versionState: z.string().nullable(),
    versionCreated: NullableDate,
    versionUpdated: NullableDate,
})

type RequestRow = z.infer<typeof RequestRow>

type ApprovalRecord = Omit<RequestRow, 'versionId' | 'versionDisplayName' | 'versionState' | 'versionCreated' | 'versionUpdated'> & {
    flowVersion?: { id: string, displayName: string, flowId: string, state: string, created: string, updated: string }
}

export type FlowApprovals = {
    gate: PublishApprovalGate
    routes: PluginRoute[]
    assertCanDeleteFlows(params: { principal: ScopedPrincipal, operations: ProjectContentOperation[] }): Promise<void>
}
