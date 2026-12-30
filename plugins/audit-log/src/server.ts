import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { auditEventList } from './list'
import { auditEventRecorder } from './record'
import { auditLogRetention } from './retention'

export default defineServerPlugin({
    id: 'audit-log',
    register(ctx) {
        ctx.plan.grant({ features: ['auditLogEnabled'] })
        ctx.events.on('application-event', async (event) => auditEventRecorder.record({ database: ctx.database, event }))
        ctx.http.route({
            method: 'GET',
            path: '/audit-events',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user', 'api-key'],
            handler: async (request) => ({ body: await auditEventList.list({ database: ctx.database, request }) }),
        })
        ctx.jobs.every({
            id: 'retention',
            intervalMs: RETENTION_INTERVAL_MS,
            handler: async () => auditLogRetention.run({ database: ctx.database, log: ctx.log, env: (name) => ctx.host.env({ name }) }),
        })
    },
})

const RETENTION_INTERVAL_MS = 60 * 60 * 1000
