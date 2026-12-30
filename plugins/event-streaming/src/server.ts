import { defineServerPlugin } from '@librepieces/plugin-sdk/server'

export default defineServerPlugin({
    id: 'event-streaming',
    register(ctx) {
        ctx.plan.grant({ features: ['eventStreamingEnabled'] })
        ctx.log.info('Event streaming enabled')
    },
})
