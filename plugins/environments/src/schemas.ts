import { z } from 'zod'

const SAFE_SLUG_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/
const SAFE_BRANCH_PATTERN = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/
const SAFE_REMOTE_URL_PATTERN = /^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+(\.git)?$/

const BranchType = z.enum(['PRODUCTION', 'DEVELOPMENT'])

const ReleaseType = z.enum(['GIT', 'PROJECT', 'ROLLBACK'])

const ConfigureRepoBody = z.object({
    projectId: z.string().min(1),
    remoteUrl: z.string().regex(SAFE_REMOTE_URL_PATTERN, 'invalidGitRepoRemoteUrl'),
    branch: z.string().regex(SAFE_BRANCH_PATTERN, 'invalidGitRepoBranch'),
    branchType: BranchType,
    sshPrivateKey: z.string().min(1),
    slug: z.string().regex(SAFE_SLUG_PATTERN, 'invalidGitRepoSlug'),
})

const PushBody = z.discriminatedUnion('type', [
    z.object({ type: z.enum(['PUSH_FLOW', 'DELETE_FLOW']), commitMessage: z.string().min(1), externalFlowIds: z.array(z.string()) }),
    z.object({ type: z.enum(['PUSH_TABLE', 'DELETE_TABLE']), commitMessage: z.string().min(1), externalTableIds: z.array(z.string()) }),
    z.object({ type: z.literal('PUSH_EVERYTHING'), commitMessage: z.string().min(1) }),
])

const ReleaseBase = {
    projectId: z.string().min(1),
    name: z.string().min(1),
    description: z.string().nullish(),
    selectedFlowsIds: z.array(z.string()).nullish(),
}

const CreateReleaseBody = z.discriminatedUnion('type', [
    z.object({ type: z.literal('GIT'), ...ReleaseBase }),
    z.object({ type: z.literal('PROJECT'), ...ReleaseBase, targetProjectId: z.string().min(1) }),
    z.object({ type: z.literal('ROLLBACK'), ...ReleaseBase, projectReleaseId: z.string().min(1) }),
])

const DiffBody = z.discriminatedUnion('type', [
    z.object({ type: z.literal('GIT'), projectId: z.string().min(1) }),
    z.object({ type: z.literal('PROJECT'), projectId: z.string().min(1), targetProjectId: z.string().min(1) }),
    z.object({ type: z.literal('ROLLBACK'), projectId: z.string().min(1), projectReleaseId: z.string().min(1) }),
])

const ListReleasesQuery = z.object({
    projectId: z.string().min(1),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
})

const FieldSnapshot = z.object({
    name: z.string(),
    type: z.string(),
    externalId: z.string(),
    data: z.object({ options: z.array(z.object({ value: z.string() })) }).nullish().transform((value) => value ?? null),
})

const TableSnapshot = z.object({
    id: z.string(),
    name: z.string(),
    externalId: z.string(),
    status: z.string().nullish().transform((value) => value ?? null),
    trigger: z.string().nullish().transform((value) => value ?? null),
    fields: z.array(FieldSnapshot),
})

const FolderSnapshot = z.object({
    externalId: z.string(),
    displayName: z.string(),
    displayOrder: z.number(),
})

const ConnectionSnapshot = z.object({
    externalId: z.string(),
    pieceName: z.string(),
    displayName: z.string(),
})

const FlowSnapshot = z.looseObject({
    id: z.string(),
    externalId: z.string(),
    status: z.string(),
    folderId: z.string().nullish().transform((value) => value ?? null),
    folderExternalId: z.string().nullish().transform((value) => value ?? null),
    publishedVersionId: z.string().nullish().transform((value) => value ?? null),
    version: z.looseObject({
        displayName: z.string(),
        trigger: z.unknown(),
        schemaVersion: z.string().nullish().transform((value) => value ?? null),
        notes: z.array(z.unknown()).nullish().transform((value) => value ?? null),
    }),
})

const StoredState = z.object({
    flows: z.array(FlowSnapshot).optional(),
    tables: z.array(TableSnapshot).optional(),
    folders: z.array(FolderSnapshot).optional(),
    connections: z.array(ConnectionSnapshot).optional(),
})

export const schemas = {
    ConfigureRepoBody,
    PushBody,
    CreateReleaseBody,
    DiffBody,
    ListReleasesQuery,
    FlowSnapshot,
    TableSnapshot,
    FolderSnapshot,
    ConnectionSnapshot,
    StoredState,
    ReleaseType,
    BranchType,
}

export type ConfigureRepoBody = z.infer<typeof ConfigureRepoBody>
export type PushBody = z.infer<typeof PushBody>
export type CreateReleaseBody = z.infer<typeof CreateReleaseBody>
export type DiffBody = z.infer<typeof DiffBody>
export type StoredState = z.infer<typeof StoredState>
export type BranchType = z.infer<typeof BranchType>
export type ReleaseType = z.infer<typeof ReleaseType>
