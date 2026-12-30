import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { pieceSetResolver } from './resolver'
import { pieceSetRoutes } from './routes'

export default defineServerPlugin({
    id: 'piece-sets',
    register(ctx) {
        ctx.plan.grant({ features: ['managePiecesEnabled'] })
        const resolver = pieceSetResolver.create({ database: ctx.database, ids: ctx.ids, cache: ctx.cache, log: ctx.log })
        ctx.pieces.provideVisibility(resolver.visibility)
        ctx.pieces.provideRequiredActions(resolver.requiredActions)
        pieceSetRoutes.register({ http: ctx.http, database: ctx.database, ids: ctx.ids, resolver })
    },
})
