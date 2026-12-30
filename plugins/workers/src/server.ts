import { defineServerPlugin } from '@librepieces/plugin-sdk/server'

export default defineServerPlugin({
    id: 'workers',
    register(ctx) {
        ctx.plan.grant({ features: ['workerGroupsEnabled'] })
        const rateLimiter = ctx.host.env({ name: RATE_LIMITER_ENV })
        if (rateLimiter !== 'true') {
            ctx.log.warn(`${RATE_LIMITER_ENV} is not true, project concurrency limits set on the worker groups page are not applied`)
        }
        ctx.log.info('Worker groups enabled')
    },
})

const RATE_LIMITER_ENV = 'AP_PROJECT_RATE_LIMITER_ENABLED'
