import { z } from 'zod'

function emptyConfig(): PieceSetConfig {
    return {
        pieces: { mode: 'include_all', exceptions: [] },
        selectedActions: {},
        selectedTriggers: {},
        requiredActions: { mode: 'any', actions: {} },
    }
}

function parse({ value }: { value: unknown }): PieceSetConfig {
    const raw = typeof value === 'string' ? safeJson({ text: value }) : value
    const parsed = PieceSetConfigSchema.safeParse(raw ?? {})
    return parsed.success ? parsed.data : emptyConfig()
}

function isPieceVisible({ config, pieceName }: { config: PieceSetConfig, pieceName: string }): boolean {
    const listed = config.pieces.exceptions.includes(pieceName)
    return config.pieces.mode === 'include_all' ? !listed : listed
}

function isComponentVisible({ selected, name }: { selected: string[] | undefined, name: string }): boolean {
    return selected === undefined || selected.includes(name)
}

function isActionIncluded({ config, pieceName, actionName }: { config: PieceSetConfig, pieceName: string, actionName: string }): boolean {
    return isPieceVisible({ config, pieceName }) && isComponentVisible({ selected: config.selectedActions[pieceName], name: actionName })
}

function showsEverything({ config }: { config: PieceSetConfig }): boolean {
    return config.pieces.mode === 'include_all'
        && config.pieces.exceptions.length === 0
        && Object.keys(config.selectedActions).length === 0
        && Object.keys(config.selectedTriggers).length === 0
}

function applyUpdate({ current, request }: { current: PieceSetConfig, request: UpdatePieceSetRequest }): PieceSetConfig {
    const withVisibility: PieceSetConfig = {
        ...current,
        pieces: request.pieces ?? current.pieces,
        selectedActions: applySelections({ current: current.selectedActions, selections: request.actions }),
        selectedTriggers: applySelections({ current: current.selectedTriggers, selections: request.triggers }),
    }
    return {
        ...withVisibility,
        requiredActions: {
            mode: request.requiredActions?.mode ?? current.requiredActions.mode,
            actions: filterActions({
                actions: { ...current.requiredActions.actions, ...request.requiredActions?.actions },
                keep: ({ pieceName, actionName }) => isActionIncluded({ config: withVisibility, pieceName, actionName }),
            }),
        },
    }
}

function findExcludedRequiredActions({ config, requested }: { config: PieceSetConfig, requested: ActionsByPiece }): ActionsByPiece {
    return filterActions({ actions: requested, keep: ({ pieceName, actionName }) => !isActionIncluded({ config, pieceName, actionName }) })
}

function describeActions({ actions }: { actions: ActionsByPiece }): string {
    return Object.entries(actions).flatMap(([pieceName, names]) => names.map((actionName) => `${pieceName} · ${actionName}`)).join(', ')
}

function applySelections({ current, selections }: { current: ActionsByPiece, selections: Record<string, ComponentSelection> | undefined }): ActionsByPiece {
    if (selections === undefined) {
        return current
    }
    return Object.entries(selections).reduce<ActionsByPiece>((acc, [pieceName, selection]) => {
        if (selection.mode === 'all') {
            return Object.fromEntries(Object.entries(acc).filter(([name]) => name !== pieceName))
        }
        return { ...acc, [pieceName]: unique({ values: selection.selected }) }
    }, current)
}

function filterActions({ actions, keep }: { actions: ActionsByPiece, keep: (params: { pieceName: string, actionName: string }) => boolean }): ActionsByPiece {
    return Object.fromEntries(Object.entries(actions)
        .map(([pieceName, names]): [string, string[]] => [pieceName, unique({ values: names }).filter((actionName) => keep({ pieceName, actionName }))])
        .filter(([, names]) => names.length > 0))
}

function unique({ values }: { values: string[] }): string[] {
    return [...new Set(values)]
}

function safeJson({ text }: { text: string }): unknown {
    try {
        return JSON.parse(text)
    }
    catch {
        return null
    }
}

const ActionsByPieceSchema = z.record(z.string(), z.array(z.string()))

const PieceSelectionSchema = z.object({
    mode: z.enum(['include_all', 'exclude_all']).default('include_all'),
    exceptions: z.array(z.string()).default([]),
})

const RequiredActionsSchema = z.object({
    mode: z.enum(['any', 'all']).default('any'),
    actions: ActionsByPieceSchema.default({}),
})

const PieceSetConfigSchema = z.object({
    pieces: PieceSelectionSchema.default({ mode: 'include_all', exceptions: [] }),
    selectedActions: ActionsByPieceSchema.default({}),
    selectedTriggers: ActionsByPieceSchema.default({}),
    requiredActions: RequiredActionsSchema.default({ mode: 'any', actions: {} }),
})

const ComponentSelectionSchema = z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('all') }),
    z.object({ mode: z.literal('selected'), selected: z.array(z.string()) }),
])

export const pieceSetConfig = {
    emptyConfig,
    parse,
    isPieceVisible,
    isComponentVisible,
    showsEverything,
    applyUpdate,
    findExcludedRequiredActions,
    describeActions,
}

const MAX_NAME_LENGTH = 255
const MAX_LIST_LENGTH = 5000

const BoundedNameSchema = z.string().max(MAX_NAME_LENGTH)

const BoundedActionsByPieceSchema = z.record(BoundedNameSchema, z.array(BoundedNameSchema).max(MAX_LIST_LENGTH))

const BoundedPieceSelectionSchema = z.object({
    mode: z.enum(['include_all', 'exclude_all']).default('include_all'),
    exceptions: z.array(BoundedNameSchema).max(MAX_LIST_LENGTH).default([]),
})

const BoundedComponentSelectionSchema = z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('all') }),
    z.object({ mode: z.literal('selected'), selected: z.array(BoundedNameSchema).max(MAX_LIST_LENGTH) }),
])

export const CreatePieceSetRequestSchema = z.object({
    name: z.string().min(1).max(MAX_NAME_LENGTH),
    key: BoundedNameSchema.optional(),
    pieces: BoundedPieceSelectionSchema.optional(),
})

export const UpdatePieceSetRequestSchema = z.object({
    name: z.string().min(1).max(MAX_NAME_LENGTH).optional(),
    key: BoundedNameSchema.optional(),
    pieces: BoundedPieceSelectionSchema.optional(),
    actions: z.record(BoundedNameSchema, BoundedComponentSelectionSchema).optional(),
    triggers: z.record(BoundedNameSchema, BoundedComponentSelectionSchema).optional(),
    requiredActions: z.object({
        mode: z.enum(['any', 'all']).optional(),
        actions: BoundedActionsByPieceSchema.optional(),
    }).optional(),
})

export const DuplicatePieceSetRequestSchema = z.object({
    name: z.string().min(1).max(MAX_NAME_LENGTH),
})

export const AssignProjectsRequestSchema = z.object({
    projectIds: z.array(z.string().min(1).max(MAX_NAME_LENGTH)).min(1).max(MAX_LIST_LENGTH),
})

export const ListPieceSetsQuerySchema = z.object({
    cursor: z.string().max(MAX_LIST_LENGTH).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    name: BoundedNameSchema.optional(),
})

export type PieceSetConfig = z.infer<typeof PieceSetConfigSchema>
export type PieceSelection = z.infer<typeof PieceSelectionSchema>
export type ComponentSelection = z.infer<typeof ComponentSelectionSchema>
export type UpdatePieceSetRequest = z.infer<typeof UpdatePieceSetRequestSchema>
export type ActionsByPiece = Record<string, string[]>
