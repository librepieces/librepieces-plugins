import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { allowedOrigins } from './allowed-origins'
import { managedAuthn } from './managed-authn'
import { signingKeys } from './signing-keys'
import { vendorSdk } from './vendor-sdk'

export default defineServerPlugin({
    id: 'embedding',
    register(ctx) {
        ctx.plan.grant({ features: ['embeddingEnabled'] })
        signingKeys.register({ ctx })
        managedAuthn.register({ ctx })
        allowedOrigins.register({ ctx })
        vendorSdk.register({ ctx })
        ctx.log.info('Embedding ready', { sdk: ctx.host.publicUrl({ path: VENDOR_SDK_PATH }) })
    },
})

const VENDOR_SDK_PATH = '/api/v1/plugins/embedding/sdk.js'
