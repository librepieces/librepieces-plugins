import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { billingInfo } from './billing-info'
import { creditLedger } from './credit-ledger'
import { projectsUsage } from './projects-usage'

export default defineServerPlugin({
    id: 'usage',
    register(ctx) {
        ctx.database.migrations(creditLedger.migrations())
        ctx.usage.onCredits(async (event) => creditLedger.record({ database: ctx.database, newId: () => ctx.ids.newId(), event }))
        ctx.http.route({
            method: 'GET',
            path: '/platform-billing/info',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user'],
            handler: async (request) => ({ body: await billingInfo.get({ ctx, request }) }),
        })
        ctx.http.route({
            method: 'GET',
            path: '/platform-billing/projects-usage',
            mount: 'api',
            access: 'platform-admin',
            principals: ['user'],
            handler: async (request) => ({ body: await projectsUsage.list({ database: ctx.database, request }) }),
        })
    },
})
