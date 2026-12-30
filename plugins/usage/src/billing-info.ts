import { pluginError } from '@librepieces/plugin-sdk/server'
import type { PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { platformUsage } from './platform-usage'
import type { PlatformUsage } from './platform-usage'

async function get({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<BillingInformation> {
    const principal = request.principal
    if (principal === null) {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', params: {} })
    }
    const plan = await ctx.usage.platformPlan({ platformId: principal.platformId })
    const usage = await platformUsage.compute({
        database: ctx.database,
        platformId: principal.platformId,
        includedCredits: includedCreditsOf({ plan }),
        now: new Date(),
    })
    return {
        plan,
        usage,
        creditsResetInterval: null,
        planInterval: null,
        autumnPlanName: null,
        scheduledPlanName: null,
        nextBillingDate: '',
        nextBillingAmount: 0,
        cancelAt: null,
        trialEndsAt: null,
        creditsFeature: null,
        appSumoCreditsFeature: null,
        seatsFeature: null,
        hasPaymentMethod: false,
        billingEnforced: false,
        billingUnavailable: false,
        includedSeats: null,
        additionalSeats: null,
        selfServeTrial: { state: 'ineligible', startedAt: null, endsAt: null, seatGraceEndsAt: null },
        rewardedInvitesLeft: null,
    }
}

function includedCreditsOf({ plan }: { plan: Record<string, unknown> }): number {
    const value = plan.includedCredits
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export const billingInfo = { get }

type BillingInformation = {
    plan: Record<string, unknown>
    usage: PlatformUsage
    creditsResetInterval: null
    planInterval: null
    autumnPlanName: null
    scheduledPlanName: null
    nextBillingDate: string
    nextBillingAmount: number
    cancelAt: null
    trialEndsAt: null
    creditsFeature: null
    appSumoCreditsFeature: null
    seatsFeature: null
    hasPaymentMethod: boolean
    billingEnforced: boolean
    billingUnavailable: boolean
    includedSeats: null
    additionalSeats: null
    selfServeTrial: { state: 'ineligible', startedAt: null, endsAt: null, seatGraceEndsAt: null }
    rewardedInvitesLeft: null
}
