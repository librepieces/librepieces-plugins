import type { MailMessage } from '@librepieces/plugin-sdk/server'

export const templates = {
    render({ message }: { message: MailMessage }): RenderedMail {
        const hello = message.to.firstName === null ? 'Hello,' : `Hello ${message.to.firstName},`
        switch (message.kind) {
            case 'email-verification':
                return linkMail({ subject: 'Verify your email', hello, intro: 'Confirm your email address to finish creating your account.', action: 'Verify email', link: message.link })
            case 'password-reset':
                return linkMail({ subject: 'Reset your password', hello, intro: 'Someone asked to reset the password of your account. If it was not you, ignore this email.', action: 'Reset password', link: message.link })
            case 'invitation':
                return linkMail({ subject: 'You are invited', hello, intro: 'You were invited to join a workspace.', action: 'Accept invitation', link: message.link })
            case 'project-member-added':
                return linkMail({ subject: 'You were added to a project', hello, intro: 'You now have access to a new project.', action: 'Open project', link: message.link })
            case 'login-code':
                return codeMail({ subject: 'Your sign-in code', hello, intro: 'Use this code to sign in:', code: message.code })
            case 'email-change-code':
                return codeMail({ subject: 'Confirm your new email', hello, intro: 'Use this code to confirm your new email address:', code: message.code })
            case 'platform-deleted':
                return textMail({ subject: 'Your platform will be deleted', hello, lines: [`Your platform was scheduled for deletion. Its data will be removed permanently on ${message.purgeDate}.`] })
        }
    },
    test(): RenderedMail {
        return textMail({ subject: 'SMTP test', hello: 'Hello,', lines: ['This is a test email. Your SMTP settings work.'] })
    },
}

function linkMail({ subject, hello, intro, action, link }: { subject: string, hello: string, intro: string, action: string, link: string }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${intro}\n\n${action}: ${link}\n`,
        html: layout({ body: `<p>${escape(hello)}</p><p>${escape(intro)}</p><p><a href="${escape(link)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#ffffff;border-radius:6px;text-decoration:none">${escape(action)}</a></p><p style="color:#6b7280;font-size:12px">${escape(link)}</p>` }),
    }
}

function codeMail({ subject, hello, intro, code }: { subject: string, hello: string, intro: string, code: string }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${intro} ${code}\n`,
        html: layout({ body: `<p>${escape(hello)}</p><p>${escape(intro)}</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${escape(code)}</p>` }),
    }
}

function textMail({ subject, hello, lines }: { subject: string, hello: string, lines: string[] }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${lines.join('\n\n')}\n`,
        html: layout({ body: [hello, ...lines].map((line) => `<p>${escape(line)}</p>`).join('') }),
    }
}

function layout({ body }: { body: string }): string {
    return `<!DOCTYPE html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827;line-height:1.5"><div style="max-width:560px;margin:0 auto;padding:24px">${body}</div></body></html>`
}

function escape(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export type RenderedMail = { subject: string, text: string, html: string }
