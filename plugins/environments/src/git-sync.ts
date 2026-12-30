import path from 'node:path'
import { pluginError, PluginRoute, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { common, IsoDate, ScopedPrincipal } from './common'
import { git, GitRemote } from './git'
import { repoLayout } from './layout'
import { PushBody, schemas, StoredState } from './schemas'

export function gitSync({ ctx }: { ctx: ServerContext }): GitSync {
    const findByProject = async ({ projectId }: { projectId: string }): Promise<GitRepoRow | null> => {
        const rows = await ctx.database.query({ sql: `SELECT ${REPO_COLUMNS} FROM "git_repo" WHERE "projectId" = $1`, params: [projectId] })
        return rows.length === 0 ? null : GitRepoRow.parse(rows[0])
    }

    const allowList = (): string[] => (ctx.host.env({ name: 'AP_SSRF_ALLOW_LIST' }) ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)

    const remoteOf = async ({ repo }: { repo: GitRepoRow }): Promise<GitRemote> => {
        if (repo.sshPrivateKey === null) {
            throw pluginError({ status: 400, code: 'INVALID_GIT_CREDENTIALS', params: { message: 'The repository has no SSH key, connect it again' } })
        }
        const { data: sshPrivateKey, error } = await settle(ctx.secrets.decrypt(repo.sshPrivateKey))
        if (error !== null || sshPrivateKey === null) {
            throw pluginError({ status: 400, code: 'INVALID_GIT_CREDENTIALS', params: { message: 'The stored SSH key cannot be read, connect the repository again' } })
        }
        return { remoteUrl: repo.remoteUrl, sshPrivateKey, allowList: allowList() }
    }

    const push = async ({ repo, body, principal }: { repo: GitRepoRow, body: PushBody, principal: ScopedPrincipal }): Promise<void> => {
        const remote = await remoteOf({ repo })
        const author = await common.authorOf({ ctx, principal })
        const state = body.type === 'DELETE_FLOW' || body.type === 'DELETE_TABLE' ? null : await ctx.projects.exportState({ projectId: repo.projectId })
        if (body.type === 'PUSH_FLOW' && state !== null) {
            const published = new Set(state.flows.map((flow) => flow.externalId))
            const unpublished = body.externalFlowIds.filter((externalId) => !published.has(externalId))
            if (body.externalFlowIds.length === 0 || unpublished.length > 0) {
                const detail = unpublished.length === 0 ? '' : `. Not published: ${unpublished.join(', ')}`
                throw pluginError({ status: 400, code: 'VALIDATION', params: { message: `Only published flows can be pushed to Git${detail}` } })
            }
        }
        await common.serialize({ key: repo.id, fn: async () => withPushRetry({ fn: async () => git.withWorkingTree({
            remote,
            branch: repo.branch,
            createBranch: true,
            fn: async (tree) => {
                const root = path.join(tree.dir, repo.slug)
                switch (body.type) {
                    case 'PUSH_FLOW':
                        await repoLayout.writeFlows({ root, flows: (state?.flows ?? []).filter((flow) => body.externalFlowIds.includes(flow.externalId)) })
                        break
                    case 'DELETE_FLOW':
                        await repoLayout.remove({ root, kind: 'flows', externalIds: body.externalFlowIds })
                        break
                    case 'PUSH_TABLE':
                        await repoLayout.writeTables({ root, tables: (state?.tables ?? []).filter((table) => body.externalTableIds.includes(table.externalId)) })
                        break
                    case 'DELETE_TABLE':
                        await repoLayout.remove({ root, kind: 'tables', externalIds: body.externalTableIds })
                        break
                    case 'PUSH_EVERYTHING':
                        await repoLayout.clear({ root })
                        await repoLayout.markComplete({ root })
                        await repoLayout.writeFlows({ root, flows: state?.flows ?? [] })
                        await repoLayout.writeTables({ root, tables: state?.tables ?? [] })
                        break
                }
                if (state !== null) {
                    await repoLayout.writeFolders({ root, folders: state.folders })
                    await repoLayout.writeConnections({ root, connections: state.connections })
                }
                await tree.commitAndPush({ message: body.commitMessage, author })
            },
        }) }) }).catch((error: unknown) => {
            throw common.gitFailure({ error, code: 'VALIDATION' })
        })
    }

    const routes: PluginRoute[] = [
        {
            method: 'GET',
            path: '/git-repos',
            mount: 'api',
            access: { project: { permission: 'READ_PROJECT_RELEASE', from: { query: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const repo = await findByProject({ projectId: principal.projectId })
                return { body: { data: repo === null ? [] : [withoutKey({ repo })], next: null, previous: null } }
            },
        },
        {
            method: 'POST',
            path: '/git-repos',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { body: 'projectId' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const body = common.parse({ schema: schemas.ConfigureRepoBody, value: request.body })
                common.assertSameProject({ principal, projectId: body.projectId })
                await git.testAccess({ remote: { remoteUrl: body.remoteUrl, sshPrivateKey: body.sshPrivateKey, allowList: allowList() } }).catch((error: unknown) => {
                    throw common.gitFailure({ error, code: 'INVALID_GIT_CREDENTIALS' })
                })
                const sealedKey = await ctx.secrets.encrypt(body.sshPrivateKey)
                const rows = await ctx.database.query({
                    sql: `INSERT INTO "git_repo" ("id", "created", "updated", "projectId", "remoteUrl", "branch", "branchType", "sshPrivateKey", "slug")
                          VALUES ($1, now(), now(), $2, $3, $4, $5, $6, $7)
                          ON CONFLICT ("projectId") DO UPDATE SET "updated" = now(), "remoteUrl" = EXCLUDED."remoteUrl", "branch" = EXCLUDED."branch",
                              "branchType" = EXCLUDED."branchType", "sshPrivateKey" = EXCLUDED."sshPrivateKey", "slug" = EXCLUDED."slug"
                          RETURNING ${REPO_COLUMNS}`,
                    params: [ctx.ids.newId(), principal.projectId, body.remoteUrl, body.branch, body.branchType, sealedKey, body.slug],
                })
                ctx.log.info('Git repository connected', { projectId: principal.projectId, branch: body.branch, branchType: body.branchType })
                return { status: 201, body: withoutKey({ repo: GitRepoRow.parse(rows[0]) }) }
            },
        },
        {
            method: 'DELETE',
            path: '/git-repos/:id',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { table: 'git_repo', param: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const id = request.params.id ?? ''
                const rows = await ctx.database.query({ sql: 'DELETE FROM "git_repo" WHERE "id" = $1 AND "projectId" = $2 RETURNING "id"', params: [id, principal.projectId] })
                if (rows.length === 0) {
                    throw common.notFound({ entityType: 'git_repo', entityId: id })
                }
                return { status: 204 }
            },
        },
        {
            method: 'POST',
            path: '/git-repos/:id/push',
            mount: 'api',
            access: { project: { permission: 'WRITE_PROJECT_RELEASE', from: { table: 'git_repo', param: 'id' } } },
            principals: ['user', 'api-key'],
            handler: async (request) => {
                const principal = common.principalOf({ request })
                const body = common.parse({ schema: schemas.PushBody, value: request.body })
                const repo = await findByProject({ projectId: principal.projectId })
                if (repo === null || repo.id !== request.params.id) {
                    throw common.notFound({ entityType: 'git_repo', entityId: request.params.id ?? '' })
                }
                await push({ repo, body, principal })
                return { status: 200 }
            },
        },
    ]

    return {
        routes,

        async readState({ projectId }: { projectId: string }): Promise<StoredState> {
            const repo = await findByProject({ projectId })
            if (repo === null) {
                throw common.notFound({ entityType: 'git_repo', entityId: projectId })
            }
            const remote = await remoteOf({ repo })
            return git.withWorkingTree({
                remote,
                branch: repo.branch,
                createBranch: false,
                fn: async (tree) => {
                    const root = path.join(tree.dir, repo.slug)
                    if (!await repoLayout.exists({ root })) {
                        throw pluginError({ status: 400, code: 'VALIDATION', params: { message: `Folder ${repo.slug} does not exist in branch ${repo.branch}` } })
                    }
                    return repoLayout.read({ root })
                },
            }).catch((error: unknown) => {
                throw common.gitFailure({ error, code: 'VALIDATION' })
            })
        },

        onResourceDeleted({ kind, externalId, projectId, platformId, userId }: DeletedResource): void {
            const run = async (): Promise<void> => {
                const repo = await findByProject({ projectId })
                if (repo === null || repo.branchType !== 'DEVELOPMENT') {
                    return
                }
                await push({
                    repo,
                    body: kind === 'flow'
                        ? { type: 'DELETE_FLOW', commitMessage: `Delete flow ${externalId}`, externalFlowIds: [externalId] }
                        : { type: 'DELETE_TABLE', commitMessage: `Delete table ${externalId}`, externalTableIds: [externalId] },
                    principal: { kind: 'user', id: userId, userId, platformId, projectId },
                })
                ctx.log.info('Deleted resource removed from Git', { projectId, kind, externalId })
            }
            run().catch((error: unknown) => ctx.log.error('Removing a deleted resource from Git failed', { projectId, kind, externalId, error: error instanceof Error ? error.message : String(error) }))
        },
    }
}

async function withPushRetry({ fn }: { fn: () => Promise<void> }): Promise<void> {
    const first = await settle(fn())
    if (first.error === null) {
        return
    }
    await fn()
}

async function settle<T>(promise: Promise<T>): Promise<{ data: T, error: null } | { data: null, error: unknown }> {
    try {
        return { data: await promise, error: null }
    }
    catch (error) {
        return { data: null, error }
    }
}

function withoutKey({ repo }: { repo: GitRepoRow }): Omit<GitRepoRow, 'sshPrivateKey'> {
    return {
        id: repo.id,
        created: repo.created,
        updated: repo.updated,
        projectId: repo.projectId,
        remoteUrl: repo.remoteUrl,
        branch: repo.branch,
        branchType: repo.branchType,
        slug: repo.slug,
    }
}

const REPO_COLUMNS = '"id", "created", "updated", "projectId", "remoteUrl", "branch", "branchType", "sshPrivateKey", "slug"'

const GitRepoRow = z.object({
    id: z.string(),
    created: IsoDate,
    updated: IsoDate,
    projectId: z.string(),
    remoteUrl: z.string(),
    branch: z.string(),
    branchType: schemas.BranchType,
    sshPrivateKey: z.string().nullable(),
    slug: z.string(),
})

type GitRepoRow = z.infer<typeof GitRepoRow>

export type GitSync = {
    routes: PluginRoute[]
    readState(params: { projectId: string }): Promise<StoredState>
    onResourceDeleted(params: DeletedResource): void
}

type DeletedResource = {
    kind: 'flow' | 'table'
    externalId: string
    projectId: string
    platformId: string
    userId: string
}
