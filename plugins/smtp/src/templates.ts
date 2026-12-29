import type { BrandedMailMessage, MailBrand } from '@librepieces/plugin-sdk/server'

export const templates = {
    render({ message }: { message: BrandedMailMessage }): RenderedMail {
        const brand = message.brand
        const hello = message.to.firstName === null ? 'Hello,' : `Hello ${message.to.firstName},`
        switch (message.kind) {
            case 'email-verification':
                return linkMail({ brand, subject: 'Verify your email', hello, intro: `Confirm your email address to finish creating your ${brand.name} account.`, action: 'Verify email', link: message.link })
            case 'password-reset':
                return linkMail({ brand, subject: 'Reset your password', hello, intro: `Someone asked to reset the password of your ${brand.name} account. If it was not you, ignore this email.`, action: 'Reset password', link: message.link })
            case 'invitation':
                return linkMail({ brand, subject: `You are invited to ${brand.name}`, hello, intro: 'You were invited to join a workspace.', action: 'Accept invitation', link: message.link })
            case 'project-member-added':
                return linkMail({ brand, subject: 'You were added to a project', hello, intro: 'You now have access to a new project.', action: 'Open project', link: message.link })
            case 'login-code':
                return codeMail({ brand, subject: 'Your sign-in code', hello, intro: 'Use this code to sign in:', code: message.code })
            case 'email-change-code':
                return codeMail({ brand, subject: 'Confirm your new email', hello, intro: 'Use this code to confirm your new email address:', code: message.code })
            case 'platform-deleted':
                return textMail({ brand, subject: 'Your platform will be deleted', hello, lines: [`Your platform was scheduled for deletion. Its data will be removed permanently on ${message.purgeDate}.`] })
            case 'flow-run-failed':
                return linkMail({
                    brand,
                    subject: `[${message.projectName}] ${message.flowName} failed`,
                    hello,
                    intro: `The flow "${message.flowName}" in project "${message.projectName}" failed on step "${message.stepName}".${message.errorMessage === null ? '' : ` Error: ${message.errorMessage}`} Further failures of this flow today are summarized in a daily email.`,
                    action: 'View run',
                    link: message.runLink,
                })
            case 'flow-failures-digest':
                return listMail({
                    brand,
                    subject: `[${message.projectName}] Failed runs on ${message.day}`,
                    hello,
                    intro: `These flows in project "${message.projectName}" failed again on ${message.day}:`,
                    items: message.items.map((item) => ({ label: `${item.flowName}: ${item.failures} failed run${item.failures === 1 ? '' : 's'}`, link: item.link })),
                })
            case 'custom':
                return {
                    subject: message.subject,
                    text: message.text,
                    html: message.html ?? layout({ brand, body: message.text.split('\n\n').map((line) => `<p>${escape(line)}</p>`).join('') }),
                }
        }
    },
}

function linkMail({ brand, subject, hello, intro, action, link }: { brand: MailBrand, subject: string, hello: string, intro: string, action: string, link: string }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${intro}\n\n${action}: ${link}\n`,
        html: layout({ brand, body: `<p>${escape(hello)}</p><p>${escape(intro)}</p><p>${button({ brand, action, link })}</p><p style="color:#6b7280;font-size:12px">${escape(link)}</p>` }),
    }
}

function listMail({ brand, subject, hello, intro, items }: { brand: MailBrand, subject: string, hello: string, intro: string, items: { label: string, link: string }[] }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${intro}\n\n${items.map((item) => `- ${item.label}: ${item.link}`).join('\n')}\n`,
        html: layout({ brand, body: `<p>${escape(hello)}</p><p>${escape(intro)}</p><ul>${items.map((item) => `<li><a href="${escape(item.link)}" style="color:${escape(brand.primaryColor)}">${escape(item.label)}</a></li>`).join('')}</ul>` }),
    }
}

function codeMail({ brand, subject, hello, intro, code }: { brand: MailBrand, subject: string, hello: string, intro: string, code: string }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${intro} ${code}\n`,
        html: layout({ brand, body: `<p>${escape(hello)}</p><p>${escape(intro)}</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${escape(code)}</p>` }),
    }
}

function textMail({ brand, subject, hello, lines }: { brand: MailBrand, subject: string, hello: string, lines: string[] }): RenderedMail {
    return {
        subject,
        text: `${hello}\n\n${lines.join('\n\n')}\n`,
        html: layout({ brand, body: [hello, ...lines].map((line) => `<p>${escape(line)}</p>`).join('') }),
    }
}

function button({ brand, action, link }: { brand: MailBrand, action: string, link: string }): string {
    return `<a href="${escape(link)}" style="display:inline-block;padding:10px 16px;background:${escape(brand.primaryColor)};color:#ffffff;border-radius:6px;text-decoration:none">${escape(action)}</a>`
}

function layout({ brand, body }: { brand: MailBrand, body: string }): string {
    const header = brand.logoUrl === null ? `<p style="font-size:18px;font-weight:bold">${escape(brand.name)}</p>` : `<img src="${escape(brand.logoUrl)}" alt="${escape(brand.name)}" style="max-height:40px;margin-bottom:16px">`
    return `<!DOCTYPE html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827;line-height:1.5"><div style="max-width:560px;margin:0 auto;padding:24px">${header}${body}</div></body></html>`
}

function escape(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export type RenderedMail = { subject: string, text: string, html: string }
