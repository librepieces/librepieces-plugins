import { HostInfo, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { ssoSettings } from './settings'
import { values } from './values'

async function read({ executor, platformId, lock }: { executor: SqlExecutor, platformId: string, lock: boolean }): Promise<PlatformSignIn | null> {
    const [row] = await executor.query({
        sql: lock ? `${SELECT_PLATFORM} FOR UPDATE` : SELECT_PLATFORM,
        params: [platformId],
    })
    if (row === undefined) {
        return null
    }
    const providers = values.json({ row, key: 'federatedAuthProviders' })
    const parsed = FederatedProviders.safeParse(providers)
    return {
        id: values.text({ row, key: 'id' }),
        emailAuthEnabled: values.flag({ row, key: 'emailAuthEnabled' }),
        googleAuthEnabled: values.flag({ row, key: 'googleAuthEnabled' }),
        saml: parsed.success ? parsed.data.saml ?? null : null,
    }
}

async function writeLiveSaml({ executor, platformId, saml }: { executor: SqlExecutor, platformId: string, saml: LiveSaml | null }): Promise<void> {
    await executor.query({
        sql: 'UPDATE "platform" SET "federatedAuthProviders" = COALESCE("federatedAuthProviders", \'{}\'::jsonb) || jsonb_build_object(\'saml\', $2::jsonb), "updated" = now() WHERE "id" = $1',
        params: [platformId, saml === null ? 'null' : JSON.stringify(liveSamlOf({ saml }))],
    })
}

function hasOtherWorkingMethod({ platform, host }: { platform: PlatformSignIn, host: HostInfo }): boolean {
    return platform.emailAuthEnabled || (ssoSettings.google({ host }) !== null && platform.googleAuthEnabled)
}

function liveSamlOf({ saml }: { saml: LiveSaml }): LiveSaml {
    return {
        idpMetadata: saml.idpMetadata,
        idpCertificate: saml.idpCertificate,
        ...(saml.attributeMapping === undefined ? {} : { attributeMapping: saml.attributeMapping }),
    }
}

export const platformStore = {
    read,
    writeLiveSaml,
    hasOtherWorkingMethod,
    liveSamlOf,
}

const SELECT_PLATFORM = 'SELECT "id", "emailAuthEnabled", "googleAuthEnabled", "federatedAuthProviders" FROM "platform" WHERE "id" = $1'

const StoredSaml = z.object({
    idpMetadata: z.string(),
    idpCertificate: z.string(),
    attributeMapping: z.object({ email: z.string(), firstName: z.string(), lastName: z.string() }).optional(),
})

const FederatedProviders = z.object({
    saml: StoredSaml.nullish(),
})

export const SamlSetupBody = z.object({
    idpMetadata: z.string().trim().min(1).max(1_000_000),
    idpCertificate: z.string().trim().min(1).max(100_000),
    attributeMapping: z.object({
        email: z.string().trim().min(1),
        firstName: z.string().trim().min(1),
        lastName: z.string().trim().min(1),
    }).optional(),
})

export type LiveSaml = z.infer<typeof StoredSaml>

export type PlatformSignIn = {
    id: string
    emailAuthEnabled: boolean
    googleAuthEnabled: boolean
    saml: LiveSaml | null
}
