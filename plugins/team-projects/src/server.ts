import { defineServerPlugin } from '@librepieces/plugin-sdk/server'

export default defineServerPlugin({
    id: 'team-projects',
    register(ctx) {
        const raw = ctx.host.env({ name: LIMIT_ENV })
        const limit = parseLimit({ raw })
        if (limit === INVALID) {
            ctx.log.warn(`${LIMIT_ENV} is not a non-negative integer, team projects are unlimited`, { value: raw })
        }
        const billedTeamProjectsLimit = limit === INVALID ? null : limit
        ctx.plan.setLimits({ limits: { billedTeamProjectsLimit } })
        ctx.log.info('Team projects enabled', { billedTeamProjectsLimit })
    },
})

function parseLimit({ raw }: { raw: string | undefined }): number | null | typeof INVALID {
    if (raw === undefined || raw.trim().length === 0) {
        return null
    }
    const value = Number(raw.trim())
    return Number.isInteger(value) && value >= 0 ? value : INVALID
}

const LIMIT_ENV = 'AP_TEAM_PROJECTS_LIMIT'
const INVALID = Symbol('invalid')
