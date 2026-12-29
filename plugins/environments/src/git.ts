import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { BlockList, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const git = {
    async testAccess({ remote }: { remote: GitRemote }): Promise<void> {
        await withSession({ remote, fn: async (session) => {
            await run({ session, args: ['ls-remote', '--heads', '--', session.remoteUrl] })
        } })
    },

    async withWorkingTree<T>({ remote, branch, createBranch, fn }: WithWorkingTreeParams<T>): Promise<T> {
        return withSession({ remote, fn: async (session) => {
            const dir = path.join(session.dir, 'tree')
            const exists = await branchExists({ session, remoteUrl: session.remoteUrl, branch })
            if (exists) {
                await run({ session, args: ['clone', '--depth', '1', '--single-branch', '--branch', branch, '--', session.remoteUrl, dir] })
            }
            else if (createBranch) {
                await run({ session, args: ['init', '--quiet', dir] })
                await run({ session, cwd: dir, args: ['remote', 'add', 'origin', session.remoteUrl] })
                await run({ session, cwd: dir, args: ['symbolic-ref', 'HEAD', `refs/heads/${branch}`] })
            }
            else {
                throw new GitError(`Branch ${branch} does not exist in the remote repository`)
            }
            return fn({
                dir,
                commitAndPush: async ({ message, author }) => commitAndPush({ session, dir, branch, message, author }),
            })
        } })
    },
}

async function withSession<T>({ remote, fn }: { remote: GitRemote, fn: (session: GitSession) => Promise<T> }): Promise<T> {
    const pinned = await pinRemote({ remote })
    const dir = await mkdtemp(path.join(tmpdir(), 'lp-git-'))
    try {
        const keyPath = path.join(dir, 'id_key')
        const knownHostsPath = path.join(dir, 'known_hosts')
        await writeFile(keyPath, normalizeKey({ key: remote.sshPrivateKey }), { mode: 0o600 })
        await chmod(keyPath, 0o600)
        await writeFile(knownHostsPath, '', { mode: 0o600 })
        const sshCommand = [
            'ssh',
            '-F', 'none',
            '-i', quote({ value: keyPath }),
            '-o', `HostKeyAlias=${quote({ value: pinned.host })}`,
            '-o', 'IdentitiesOnly=yes',
            '-o', 'BatchMode=yes',
            '-o', 'StrictHostKeyChecking=accept-new',
            '-o', `UserKnownHostsFile=${quote({ value: knownHostsPath })}`,
            '-o', `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
        ].join(' ')
        return await fn({
            dir,
            remoteUrl: pinned.url,
            env: {
                PATH: process.env.PATH ?? '',
                HOME: dir,
                GIT_SSH_COMMAND: sshCommand,
                GIT_TERMINAL_PROMPT: '0',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
            },
        })
    }
    finally {
        await rm(dir, { recursive: true, force: true })
    }
}

async function branchExists({ session, remoteUrl, branch }: { session: GitSession, remoteUrl: string, branch: string }): Promise<boolean> {
    const output = await run({ session, args: ['ls-remote', '--heads', '--', remoteUrl, `refs/heads/${branch}`] })
    return output.trim().length > 0
}

async function commitAndPush({ session, dir, branch, message, author }: { session: GitSession, dir: string, branch: string, message: string, author: GitAuthor }): Promise<boolean> {
    await run({ session, cwd: dir, args: ['add', '--all'] })
    const status = await run({ session, cwd: dir, args: ['status', '--porcelain'] })
    if (status.trim().length === 0) {
        return false
    }
    await run({
        session,
        cwd: dir,
        args: ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', message],
    })
    await run({ session, cwd: dir, args: ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`] })
    return true
}

function run({ session, args, cwd }: { session: GitSession, args: string[], cwd?: string }): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd: cwd ?? session.dir, env: session.env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
            if (error) {
                reject(new GitError(cleanOutput({ text: String(stderr).trim() || error.message, session })))
                return
            }
            resolve(String(stdout))
        })
    })
}

async function pinRemote({ remote }: { remote: GitRemote }): Promise<PinnedRemote> {
    const at = remote.remoteUrl.indexOf('@')
    const colon = remote.remoteUrl.indexOf(':', at)
    const user = remote.remoteUrl.slice(0, at)
    const host = remote.remoteUrl.slice(at + 1, colon)
    const repoPath = remote.remoteUrl.slice(colon + 1)
    const allowed = allowListOf({ entries: remote.allowList })
    const hostAllowed = allowed.hosts.has(host.toLowerCase())
    const addresses = isIP(host) === 0 ? (await lookup(host, { all: true }).catch(() => [])).map((entry) => entry.address) : [host]
    if (addresses.length === 0) {
        throw new GitError(`Cannot resolve host ${host}`)
    }
    const address = addresses.find((candidate) => hostAllowed || isListed({ list: allowed.addresses, address: candidate }) || !isListed({ list: BLOCKED_ADDRESSES, address: candidate }))
    if (address === undefined) {
        throw new GitError(`Host ${host} resolves to a private, loopback, link-local or metadata address. Add the host or its IP to AP_SSRF_ALLOW_LIST to allow it`)
    }
    return { url: `${user}@${isIP(address) === 6 ? `[${address}]` : address}:${repoPath}`, host }
}

function allowListOf({ entries }: { entries: string[] }): { hosts: Set<string>, addresses: BlockList } {
    const addresses = new BlockList()
    const hosts = new Set<string>()
    for (const entry of entries) {
        const [ip, prefix] = entry.split('/')
        const family = isIP(ip ?? '')
        if (family === 0) {
            hosts.add(entry.toLowerCase())
        }
        else if (prefix === undefined) {
            addresses.addAddress(ip ?? '', family === 6 ? 'ipv6' : 'ipv4')
        }
        else if (Number.isInteger(Number(prefix))) {
            addresses.addSubnet(ip ?? '', Number(prefix), family === 6 ? 'ipv6' : 'ipv4')
        }
    }
    return { hosts, addresses }
}

function isListed({ list, address }: { list: BlockList, address: string }): boolean {
    const mapped = address.toLowerCase().startsWith('::ffff:') ? address.slice('::ffff:'.length) : null
    if (mapped !== null && isIP(mapped) === 4) {
        return list.check(mapped, 'ipv4')
    }
    return list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')
}

function blockedAddresses(): BlockList {
    const list = new BlockList()
    for (const [network, prefix] of BLOCKED_IPV4) {
        list.addSubnet(network, prefix, 'ipv4')
    }
    for (const [network, prefix] of BLOCKED_IPV6) {
        list.addSubnet(network, prefix, 'ipv6')
    }
    return list
}

function normalizeKey({ key }: { key: string }): string {
    return `${key.replace(/\r\n/g, '\n').trim()}\n`
}

function quote({ value }: { value: string }): string {
    return `'${value.replace(/'/g, `'\\''`)}'`
}

function cleanOutput({ text, session }: { text: string, session: GitSession }): string {
    const withoutNoise = text
        .split(/\r?\n/)
        .filter((line) => !HOST_ADDED_LINE.test(line))
        .join('\n')
        .trim()
    return withoutNoise.replace(tempDirPattern({ dir: session.dir }), '<tmp>').replace(TEMP_DIR_FALLBACK, '<tmp>').slice(0, MAX_ERROR_LENGTH)
}

function tempDirPattern({ dir }: { dir: string }): RegExp {
    const forward = dir.replace(/\\/g, '/')
    const drive = /^([A-Za-z]):\//.exec(forward)
    const variants = [
        dir,
        dir.replace(/\\/g, '\\\\'),
        forward,
        ...(drive === null ? [] : [`/${(drive[1] ?? '').toLowerCase()}/${forward.slice(3)}`]),
    ]
    const alternatives = [...new Set(variants)]
        .sort((a, b) => b.length - a.length)
        .map((variant) => variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return new RegExp(alternatives.join('|'), process.platform === 'win32' ? 'gi' : 'g')
}

export class GitError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'GitError'
    }
}

const BLOCKED_IPV4: [string, number][] = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
]

const BLOCKED_IPV6: [string, number][] = [
    ['::', 127],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
]

const BLOCKED_ADDRESSES = blockedAddresses()

const COMMAND_TIMEOUT_MS = 120_000
const CONNECT_TIMEOUT_SECONDS = 20
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const MAX_ERROR_LENGTH = 2_000

const TEMP_DIR_FALLBACK = /[^\s'"`]*lp-git-[A-Za-z0-9]{6}/g

const HOST_ADDED_LINE = /^\s*Warning: Permanently added .* to the list of known hosts\.?\s*$/i

export type GitRemote = {
    remoteUrl: string
    sshPrivateKey: string
    allowList: string[]
}

type PinnedRemote = {
    url: string
    host: string
}

export type GitAuthor = {
    name: string
    email: string
}

export type GitWorkingTree = {
    dir: string
    commitAndPush(params: { message: string, author: GitAuthor }): Promise<boolean>
}

type WithWorkingTreeParams<T> = {
    remote: GitRemote
    branch: string
    createBranch: boolean
    fn: (tree: GitWorkingTree) => Promise<T>
}

type GitSession = {
    dir: string
    remoteUrl: string
    env: Record<string, string>
}
