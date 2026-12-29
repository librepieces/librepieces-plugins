import { PluginOutbound } from '@librepieces/plugin-sdk/server'
import { errors } from '../errors'
import { ProviderConfig } from '../schema'
import { awsProvider } from './aws'
import { cyberarkProvider } from './cyberark'
import { hashicorpProvider } from './hashicorp'

async function check({ outbound, provider }: { outbound: PluginOutbound, provider: ProviderConfig }): Promise<void> {
    switch (provider.providerId) {
        case 'hashicorp':
            return hashicorpProvider.check({ outbound, config: provider.config })
        case 'aws':
            return awsProvider.check({ config: provider.config })
        case 'cyberark-conjur':
            return cyberarkProvider.check({ outbound, config: provider.config })
        case 'onepassword':
            throw onePasswordUnsupported()
    }
}

async function fetchSecret({ outbound, provider, params }: { outbound: PluginOutbound, provider: ProviderConfig, params: string[] }): Promise<string> {
    switch (provider.providerId) {
        case 'hashicorp':
            return hashicorpProvider.fetchSecret({ outbound, config: provider.config, params })
        case 'aws':
            return awsProvider.fetchSecret({ config: provider.config, params })
        case 'cyberark-conjur':
            return cyberarkProvider.fetchSecret({ outbound, config: provider.config, params })
        case 'onepassword':
            throw onePasswordUnsupported()
    }
}

function onePasswordUnsupported(): Error {
    return errors.connectionFailed({
        provider: 'onepassword',
        message: '1Password is not supported by this server yet. Use HashiCorp Vault, AWS Secrets Manager or CyberArk Conjur',
    })
}

export const secretProviders = { check, fetchSecret }
