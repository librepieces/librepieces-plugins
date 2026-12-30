import { defineServerPlugin, ServerContext } from '@librepieces/plugin-sdk/server'
import { emailDomains } from './email-domains'
import { googleSignIn } from './google-sign-in'
import { platformStore } from './platform-store'
import { samlSignIn } from './saml-sign-in'
import { ssoSettings } from './settings'
import { ssoProviders } from './sso-providers'

export default defineServerPlugin({
    id: 'sso',
    register(ctx) {
        ctx.plan.grant({ features: ['ssoEnabled', 'multipleEmailDomainsEnabled'] })
        ctx.auth.provideDomainDirectory(emailDomains.directory({ database: ctx.database }))
        ctx.auth.onLiveSamlChanged(async (change) => ssoProviders.followLiveSaml({ change, ctx }))
        ctx.auth.provideThirdPartyRedirectUrl(async () => ssoSettings.googleRedirectUrl({ host: ctx.host }))
        ctx.flags.override({ id: 'THIRD_PARTY_AUTH_PROVIDERS_TO_SHOW_MAP', value: async ({ platformId }) => providersToShow({ ctx, platformId }) })
        ctx.flags.override({ id: 'THIRD_PARTY_AUTH_PROVIDER_REDIRECT_URL', value: async () => ssoSettings.googleRedirectUrl({ host: ctx.host }) })
        ctx.flags.override({ id: 'SAML_AUTH_ACS_URL', value: async () => ssoSettings.samlAcsUrl({ host: ctx.host }) })
        emailDomains.register({ ctx })
        ssoProviders.register({ ctx })
        googleSignIn.register({ ctx })
        samlSignIn.register({ ctx })
        ctx.log.info('Third-party sign-in ready', { google: ssoSettings.google({ host: ctx.host }) !== null })
    },
})

async function providersToShow({ ctx, platformId }: { ctx: ServerContext, platformId: string | null }): Promise<{ google: boolean, saml: boolean }> {
    const googleConfigured = ssoSettings.google({ host: ctx.host }) !== null
    if (platformId === null) {
        return { google: googleConfigured, saml: false }
    }
    const platform = await platformStore.read({ executor: ctx.database, platformId, lock: false })
    return {
        google: googleConfigured && (platform?.googleAuthEnabled ?? true),
        saml: (platform?.saml ?? null) !== null,
    }
}
