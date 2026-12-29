import { PieceVisibility, PluginCache, PluginDatabase, PluginIds, PluginLogger, RequiredActionsPolicy } from '@librepieces/plugin-sdk/server'
import { pieceSetConfig, PieceSetConfig } from './config'
import { pieceSetStore } from './store'

function create({ database, ids, cache, log }: ResolverDeps): PieceSetResolver {
    return {
        visibility: async ({ platformId, projectId }) => {
            if (platformId === null || projectId === null) {
                return null
            }
            const config = await configFor({ deps: { database, ids, cache, log }, platformId, projectId })
            return pieceSetConfig.showsEverything({ config }) ? null : toVisibility({ config })
        },
        requiredActions: async ({ platformId, projectId }) => {
            const config = await configFor({ deps: { database, ids, cache, log }, platformId, projectId })
            const actions = config.requiredActions.actions
            if (Object.keys(actions).length === 0) {
                return null
            }
            return { mode: config.requiredActions.mode, actions }
        },
        invalidatePlatform: async ({ platformId }) => {
            const { error } = await attempt({ work: () => cache.deletePrefix({ prefix: `${CACHE_PREFIX}${platformId}:` }) })
            if (error !== null) {
                log.warn('Could not clear the piece set cache', { platformId, error: error.message })
            }
        },
    }
}

async function configFor({ deps, platformId, projectId }: { deps: ResolverDeps, platformId: string, projectId: string }): Promise<PieceSetConfig> {
    const key = cacheKey({ platformId, projectId })
    const cached = await readCache({ cache: deps.cache, key, log: deps.log })
    if (cached !== null) {
        return cached
    }
    const set = await pieceSetStore.forProject({ db: deps.database, ids: deps.ids, platformId, projectId })
    await writeCache({ cache: deps.cache, key, config: set.config, log: deps.log })
    return set.config
}

function toVisibility({ config }: { config: PieceSetConfig }): PieceVisibility {
    return {
        isPieceVisible: ({ pieceName }) => pieceSetConfig.isPieceVisible({ config, pieceName }),
        isActionVisible: ({ pieceName, actionName }) => pieceSetConfig.isComponentVisible({ selected: config.selectedActions[pieceName], name: actionName }),
        isTriggerVisible: ({ pieceName, triggerName }) => pieceSetConfig.isComponentVisible({ selected: config.selectedTriggers[pieceName], name: triggerName }),
    }
}

async function readCache({ cache, key, log }: { cache: PluginCache, key: string, log: PluginLogger }): Promise<PieceSetConfig | null> {
    const { data, error } = await attempt({ work: () => cache.get({ key }) })
    if (error !== null) {
        log.warn('Could not read the piece set cache', { key, error: error.message })
        return null
    }
    return data === null ? null : pieceSetConfig.parse({ value: data })
}

async function writeCache({ cache, key, config, log }: { cache: PluginCache, key: string, config: PieceSetConfig, log: PluginLogger }): Promise<void> {
    const { error } = await attempt({ work: () => cache.set({ key, value: JSON.stringify(config), ttlSeconds: CACHE_TTL_SECONDS }) })
    if (error !== null) {
        log.warn('Could not write the piece set cache', { key, error: error.message })
    }
}

async function attempt<T>({ work }: { work: () => Promise<T> }): Promise<{ data: T, error: null } | { data: null, error: Error }> {
    try {
        return { data: await work(), error: null }
    }
    catch (error) {
        return { data: null, error: error instanceof Error ? error : new Error(String(error)) }
    }
}

function cacheKey({ platformId, projectId }: { platformId: string, projectId: string }): string {
    return `${CACHE_PREFIX}${platformId}:${projectId}`
}

const CACHE_PREFIX = 'project-config:'

const CACHE_TTL_SECONDS = 30

export const pieceSetResolver = {
    create,
}

export type PieceSetResolver = {
    visibility(params: { platformId: string | null, projectId: string | null }): Promise<PieceVisibility | null>
    requiredActions(params: { platformId: string, projectId: string }): Promise<RequiredActionsPolicy | null>
    invalidatePlatform(params: { platformId: string }): Promise<void>
}

type ResolverDeps = {
    database: PluginDatabase
    ids: PluginIds
    cache: PluginCache
    log: PluginLogger
}
