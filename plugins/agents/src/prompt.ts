import { AgentProject } from '@librepieces/plugin-sdk/server'
import { UserMemoryView } from './memory'

export const prompt = {
    system({ platformName, user, projects, projectId, memory, pageContext, now }: SystemPromptInput): string {
        const current = projects.find((project) => project.id === projectId) ?? null
        const others = projects.filter((project) => project.id !== projectId)
        const sections = [
            intro({ platformName, firstName: user.firstName }),
            [
                `Today is ${now.toISOString().slice(0, 10)}.`,
                `You are talking to ${fullName({ user })} <${user.email}>.`,
            ].join('\n'),
            projectSection({ current, others }),
            pageSection({ pageContext, projects }),
            memorySection({ memory }),
            GUIDELINES,
        ]
        return sections.filter((section) => section.length > 0).join('\n\n')
    },

    agent({ platformName, agentName, instructions, unattended, toolNames, now }: AgentPromptInput): string {
        const role = agentName === null
            ? `You are an AI agent running inside ${platformName}, a workflow automation platform.`
            : `You are "${agentName}", an AI agent built on ${platformName}, a workflow automation platform.`
        const sections = [
            role,
            `Today is ${now.toISOString().slice(0, 10)}.`,
            instructions.trim().length > 0 ? `Your instructions:\n${instructions.trim()}` : '',
            toolNames.length > 0 ? `Tools you were given: ${toolNames.join(', ')}. Use them to do the work rather than describing what you would do.` : 'You were given no tools: answer from what you know and what the request contains.',
            unattended
                ? 'You run as a step of an automated flow. Nobody is reading along and nobody can answer questions, so never ask for input: do the task with what you have, and if something is missing, say clearly what is missing in your final answer.'
                : 'Keep answers short and to the point. Ask only when you cannot go on without the answer.',
        ]
        return sections.filter((section) => section.length > 0).join('\n\n')
    },

    builder({ platformName, agentName, agentId, instructions, now }: BuilderPromptInput): string {
        return [
            `You help the user set up the AI agent "${agentName}" (id ${agentId}) on ${platformName}. Today is ${now.toISOString().slice(0, 10)}.`,
            instructions.trim().length > 0 ? `Its current instructions:\n${instructions.trim()}` : 'It has no instructions yet.',
            'Change the agent with the agent tools: rewrite its instructions, add or remove the app actions it can use, and look up pieces and connections when you need them. Explain each change in one sentence, and ask before you publish.',
        ].join('\n\n')
    },
}

function intro({ platformName, firstName }: { platformName: string, firstName: string }): string {
    const name = firstName.trim().length > 0 ? firstName.trim() : 'the user'
    return `You are the AI assistant built into ${platformName}, a workflow automation platform. You help ${name} get work done: build, test and fix flows, use the apps they connected, look things up and answer questions about their automations.`
}

function fullName({ user }: { user: PromptUser }): string {
    const name = `${user.firstName} ${user.lastName}`.trim()
    return name.length > 0 ? name : 'the user'
}

function projectSection({ current, others }: { current: AgentProject | null, others: AgentProject[] }): string {
    if (current === null && others.length === 0) {
        return 'The user has no project you can work in yet.'
    }
    const lines = current === null ? ['No project is selected for this chat.'] : [`This chat works in the project "${current.displayName}" (id ${current.id}).`]
    if (others.length > 0) {
        lines.push(`Other projects the user can open: ${others.slice(0, MAX_LISTED_PROJECTS).map((project) => `"${project.displayName}" (id ${project.id})`).join(', ')}${others.length > MAX_LISTED_PROJECTS ? ', and more' : ''}.`)
    }
    return lines.join('\n')
}

function pageSection({ pageContext, projects }: { pageContext: PromptPageContext | null, projects: AgentProject[] }): string {
    if (pageContext === null) {
        return ''
    }
    if (pageContext.kind === 'platform-admin') {
        return `The user is on the platform admin pages${pageContext.label === undefined ? '' : ` (${pageContext.label})`}.`
    }
    const project = projects.find((candidate) => candidate.id === pageContext.projectId)
    const label = pageContext.label === undefined ? '' : ` "${pageContext.label}"`
    const step = pageContext.stepName === undefined ? '' : `, step ${pageContext.stepName}`
    return `The user is looking at the ${pageContext.kind}${label} (id ${pageContext.id}${step})${project === undefined ? '' : ` in the project "${project.displayName}"`}. "This" or "it" most likely means that.`
}

function memorySection({ memory }: { memory: UserMemoryView }): string {
    const lines: string[] = []
    if (memory.instructions !== null) {
        lines.push(`How the user wants you to work:\n${memory.instructions}`)
    }
    if (memory.memories.length > 0) {
        lines.push(`What you remember about the user:\n${memory.memories.map((entry) => `- ${entry}`).join('\n')}`)
    }
    return lines.join('\n\n')
}

const MAX_LISTED_PROJECTS = 20

const GUIDELINES = [
    'How to work:',
    '- Be concise and concrete. When a tool can do the job, use it instead of explaining how the user could do it.',
    '- Ask before anything with side effects the user did not clearly ask for, such as sending messages, deleting data or running a flow live.',
    '- Never make up tool results, ids, connections or data. If a tool fails or is not available, say so plainly and suggest the next step.',
    '- When the user tells you a lasting preference or fact about themselves, save it with the memory tool if you have one.',
    '- Write answers in Markdown.',
].join('\n')

export type PromptUser = {
    firstName: string
    lastName: string
    email: string
}

export type PromptPageContext = {
    kind: string
    id?: string
    projectId?: string
    label?: string
    stepName?: string
}

export type SystemPromptInput = {
    platformName: string
    user: PromptUser
    projects: AgentProject[]
    projectId: string | null
    memory: UserMemoryView
    pageContext: PromptPageContext | null
    now: Date
}

export type AgentPromptInput = {
    platformName: string
    agentName: string | null
    instructions: string
    unattended: boolean
    toolNames: string[]
    now: Date
}

export type BuilderPromptInput = {
    platformName: string
    agentName: string
    agentId: string
    instructions: string
    now: Date
}
