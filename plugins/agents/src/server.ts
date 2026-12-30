import { defineServerPlugin } from '@librepieces/plugin-sdk/server'
import { agentRoutes } from './agent-routes'
import { chatRoutes } from './chat-routes'
import { agentEmail } from './email'
import { agentEvals } from './evals'
import { flowStepHandlers } from './flow-step'
import { memory } from './memory'
import { personalization } from './personalization'
import { workerHandlers } from './worker'

export default defineServerPlugin({
    id: 'agents',
    register(ctx) {
        ctx.database.migrations([
            {
                id: '0001-turn',
                up: `CREATE TABLE IF NOT EXISTS "librepieces_agents_turn" (
                    "runId" varchar(64) PRIMARY KEY,
                    "conversationId" varchar(21) NOT NULL REFERENCES "agent_conversation" ("id") ON DELETE CASCADE,
                    "baseMessageCount" integer NOT NULL,
                    "baseUiMessageCount" integer NOT NULL,
                    "created" timestamp with time zone NOT NULL DEFAULT now()
                )`,
            },
            {
                id: '0002-turn-created-index',
                up: 'CREATE INDEX IF NOT EXISTS "idx_librepieces_agents_turn_created" ON "librepieces_agents_turn" ("created")',
            },
        ])
        ctx.plan.grant({ features: ['chatEnabled', 'agentsEnabled'] })
        const chat = workerHandlers.create({ ctx })
        ctx.agents.provide({
            ...chat,
            ...personalization.handlers({ ctx }),
            ...flowStepHandlers.create({ ctx }),
            ...agentEmail.handlers({ ctx }),
            sweepRetention: async () => {
                await chat.sweepRetention?.()
                await flowStepHandlers.sweepRetention({ ctx })
            },
            sweepStaleConversations: async () => {
                await chat.sweepStaleConversations?.()
                await personalization.sweep({ ctx })
            },
        })
        chatRoutes.register({ ctx })
        agentRoutes.register({ ctx })
        agentEvals.register({ ctx })
        memory.register({ ctx })
        personalization.register({ ctx })
        ctx.log.info('Chat with AI and agents ready')
    },
})
