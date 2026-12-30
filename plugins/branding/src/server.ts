import { defineServerPlugin } from '@librepieces/plugin-sdk/server'

export default defineServerPlugin({
    id: 'branding',
    register(ctx) {
        ctx.plan.grant({ features: ['customAppearanceEnabled'] })
    },
})
