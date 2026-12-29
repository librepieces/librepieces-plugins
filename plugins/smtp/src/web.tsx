import { defineWebPlugin, type PageProps } from '@librepieces/plugin-sdk/web'
import { Mail } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { en } from './translations'

export default defineWebPlugin({
    id: 'smtp',
    pages: [
        { path: '/settings', access: 'platform-admin', title: 'Email (SMTP)', component: SmtpSettingsPage },
    ],
    menu: [
        { path: '/settings', access: 'platform-admin', label: 'Email (SMTP)', icon: Mail },
    ],
    translations: { en },
})

function SmtpSettingsPage({ ui, api, t }: PageProps) {
    const [form, setForm] = useState<FormState>(EMPTY_FORM)
    const [state, setState] = useState<LoadState>('loading')
    const [hasPassword, setHasPassword] = useState(false)
    const [busy, setBusy] = useState<BusyAction>(null)
    const [testTo, setTestTo] = useState('')

    useEffect(() => {
        api.get<ConfigView>('/config')
            .then((config) => {
                if (config.configured) {
                    setForm({
                        host: config.host,
                        port: String(config.port),
                        secure: config.secure,
                        username: config.username ?? '',
                        password: '',
                        senderEmail: config.senderEmail,
                        senderName: config.senderName,
                    })
                    setHasPassword(config.hasPassword)
                }
                setState(config.configured ? 'configured' : 'empty')
            })
            .catch(() => setState('error'))
    }, [])

    const update = (field: keyof FormState) => (event: { target: { value: string } }) => setForm({ ...form, [field]: event.target.value })

    const run = async ({ action, work, success }: { action: BusyAction, work: () => Promise<void>, success: string }) => {
        setBusy(action)
        try {
            await work()
            ui.toast.success(t(success))
        }
        catch (error) {
            ui.toast.error(api.errorMessage(error) ?? t('Something went wrong'))
        }
        finally {
            setBusy(null)
        }
    }

    const save = () => run({
        action: 'save',
        success: 'SMTP settings saved',
        work: async () => {
            const saved = await api.post<ConfigView>('/config', {
                host: form.host,
                port: Number(form.port),
                secure: form.secure,
                username: form.username,
                password: form.password,
                senderEmail: form.senderEmail,
                senderName: form.senderName,
            })
            setHasPassword(saved.configured && saved.hasPassword)
            setForm({ ...form, password: '' })
            setState('configured')
        },
    })

    const remove = () => run({
        action: 'remove',
        success: 'SMTP settings removed',
        work: async () => {
            await api.delete('/config')
            setForm(EMPTY_FORM)
            setHasPassword(false)
            setState('empty')
        },
    })

    const sendTest = () => run({
        action: 'test',
        success: 'Test email sent',
        work: async () => {
            await api.post('/test', { to: testTo })
        },
    })

    if (state === 'loading') {
        return null
    }
    if (state === 'error') {
        return <div className="p-6 text-sm">{t('Could not load the SMTP settings')}</div>
    }

    return (
        <div className="flex flex-col gap-6 p-6 max-w-2xl">
            <ui.Card>
                <ui.CardHeader>
                    <ui.CardTitle>{t('Email (SMTP)')}</ui.CardTitle>
                    <ui.CardDescription>{t('Sign-up, password reset and invitation emails are sent through this server.')}</ui.CardDescription>
                </ui.CardHeader>
                <ui.CardContent className="flex flex-col gap-4">
                    <div className="grid grid-cols-3 gap-4">
                        <Field label={t('Host')} id="smtp-host" ui={ui} className="col-span-2">
                            <ui.Input id="smtp-host" value={form.host} onChange={update('host')} placeholder="smtp.example.com" />
                        </Field>
                        <Field label={t('Port')} id="smtp-port" ui={ui}>
                            <ui.Input id="smtp-port" type="number" value={form.port} onChange={update('port')} />
                        </Field>
                    </div>
                    <div className="flex items-center gap-2">
                        <ui.Switch id="smtp-secure" checked={form.secure} onCheckedChange={(secure) => setForm({ ...form, secure })} />
                        <ui.Label htmlFor="smtp-secure">{t('Use TLS from the start (usually port 465)')}</ui.Label>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                        <Field label={t('Username')} id="smtp-username" ui={ui}>
                            <ui.Input id="smtp-username" value={form.username} onChange={update('username')} autoComplete="off" />
                        </Field>
                        <Field label={t('Password')} id="smtp-password" ui={ui}>
                            <ui.Input id="smtp-password" type="password" value={form.password} onChange={update('password')} autoComplete="new-password" placeholder={hasPassword ? t('Unchanged') : ''} />
                        </Field>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                        <Field label={t('Sender email')} id="smtp-sender-email" ui={ui}>
                            <ui.Input id="smtp-sender-email" type="email" value={form.senderEmail} onChange={update('senderEmail')} placeholder="noreply@example.com" />
                        </Field>
                        <Field label={t('Sender name')} id="smtp-sender-name" ui={ui}>
                            <ui.Input id="smtp-sender-name" value={form.senderName} onChange={update('senderName')} />
                        </Field>
                    </div>
                </ui.CardContent>
                <ui.CardFooter className="flex justify-between gap-2">
                    {state === 'configured' ? <ui.Button variant="outline" onClick={remove} loading={busy === 'remove'}>{t('Remove')}</ui.Button> : <span />}
                    <ui.Button onClick={save} loading={busy === 'save'}>{t('Save')}</ui.Button>
                </ui.CardFooter>
            </ui.Card>

            {state === 'configured' && (
                <ui.Card>
                    <ui.CardHeader>
                        <ui.CardTitle>{t('Send a test email')}</ui.CardTitle>
                    </ui.CardHeader>
                    <ui.CardContent className="flex items-end gap-2">
                        <Field label={t('Recipient')} id="smtp-test-to" ui={ui} className="flex-1">
                            <ui.Input id="smtp-test-to" type="email" value={testTo} onChange={(event) => setTestTo(event.target.value)} />
                        </Field>
                        <ui.Button variant="secondary" onClick={sendTest} loading={busy === 'test'}>{t('Send')}</ui.Button>
                    </ui.CardContent>
                </ui.Card>
            )}
        </div>
    )
}

function Field({ label, id, ui, className, children }: { label: string, id: string, ui: PageProps['ui'], className?: string, children: ReactNode }) {
    return (
        <div className={`flex flex-col gap-2 ${className ?? ''}`}>
            <ui.Label htmlFor={id}>{label}</ui.Label>
            {children}
        </div>
    )
}

const EMPTY_FORM: FormState = { host: '', port: '587', secure: false, username: '', password: '', senderEmail: '', senderName: '' }

type FormState = {
    host: string
    port: string
    secure: boolean
    username: string
    password: string
    senderEmail: string
    senderName: string
}

type LoadState = 'loading' | 'error' | 'empty' | 'configured'

type BusyAction = 'save' | 'remove' | 'test' | null

type ConfigView =
    | { configured: false }
    | { configured: true, host: string, port: number, secure: boolean, username: string | null, hasPassword: boolean, senderEmail: string, senderName: string }
