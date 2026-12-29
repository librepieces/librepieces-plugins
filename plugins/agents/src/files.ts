import { ServerContext } from '@librepieces/plugin-sdk/server'
import { db } from './db'

export const chatFiles = {
    async withFreshUrls({ ctx, platformId, uiMessages }: { ctx: ServerContext, platformId: string, uiMessages: unknown[] }): Promise<unknown[]> {
        return Promise.all(uiMessages.map(async (message) => {
            if (!db.isRecord(message) || !Array.isArray(message.parts)) {
                return message
            }
            const parts = await Promise.all(message.parts.map(async (part: unknown) => refreshPart({ ctx, platformId, part })))
            return { ...message, parts }
        }))
    },
}

async function refreshPart({ ctx, platformId, part }: { ctx: ServerContext, platformId: string, part: unknown }): Promise<unknown> {
    if (!db.isRecord(part) || part.type !== 'file' || typeof part.fileId !== 'string') {
        return part
    }
    const fileId = part.fileId
    try {
        return { ...part, url: await ctx.agents.fileUrl({ platformId, fileId }) }
    }
    catch {
        return part
    }
}
