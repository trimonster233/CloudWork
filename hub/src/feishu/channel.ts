import { createHmac } from 'node:crypto'
import type { Session } from '../sync/syncEngine'
import type { SessionEndReason } from '@hapi/protocol'
import type { ModelErrorNotification, ModelErrorSendOutcome, NotificationChannel } from '../notifications/notificationTypes'
import { getAgentName, getSessionName } from '../notifications/sessionInfo'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { NativeNotificationComposer } from '../notifications/nativeNotificationComposer'
import type { Store } from '../store'

const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'
const REQUEST_TIMEOUT_MS = 10_000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
const FEISHU_TOKEN_EXPIRED_CODES = new Set([99991663, 99991661, 99991668])

export interface FeishuChannelOptions {
    /** Feishu self-built app mode (same credential model as cc-connect). */
    appId?: string | null
    appSecret?: string | null
    /** Single or comma-separated receive IDs (open_id / chat_id / union_id). */
    receiveId?: string | null
    /** Optional explicit receive_id_type override; inferred from ID prefix when omitted. */
    receiveIdType?: string | null
    /** Optional custom group bot webhook mode. */
    webhookUrl?: string | null
    webhookSecret?: string | null
    /** Public HAPI URL for clickable "Open Session" card buttons. */
    publicUrl: string
    /** Optional host alias mapping: "rawHost=alias,rawHost2=alias2". */
    hostAliases?: string | null
    /** Optional API base override (default: https://open.feishu.cn). */
    apiBase?: string | null
    visibilityTracker?: VisibilityTracker | null
    backgroundOnly?: boolean
    store?: Store
}

type FeishuCardTemplate = 'green' | 'orange' | 'red' | 'blue'

type FeishuTarget = {
    receiveId: string
    receiveIdType: string
}

function buildSessionUrl(baseUrl: string, sessionId: string): string {
    try {
        return new URL(`/sessions/${sessionId}`, baseUrl).toString()
    } catch {
        const normalized = baseUrl.replace(/\/+$/, '')
        return `${normalized}/sessions/${sessionId}`
    }
}

export function parseHostAliases(raw?: string | null): Map<string, string> {
    const map = new Map<string, string>()
    if (!raw) return map
    for (const pair of raw.split(',')) {
        const idx = pair.indexOf('=')
        if (idx <= 0) continue
        const key = pair.slice(0, idx).trim()
        const value = pair.slice(idx + 1).trim()
        if (key && value) {
            map.set(key.toLowerCase(), value)
        }
    }
    return map
}

export function inferReceiveIdType(receiveId: string, explicitType?: string | null): string {
    const trimmed = explicitType?.trim()
    if (trimmed) return trimmed
    if (receiveId.startsWith('oc_')) return 'chat_id'
    if (receiveId.startsWith('on_')) return 'union_id'
    if (receiveId.startsWith('ou_')) return 'open_id'
    if (receiveId.includes('@')) return 'email'
    return 'open_id'
}

export function parseReceiveTargets(rawReceiveId?: string | null, explicitType?: string | null): FeishuTarget[] {
    if (!rawReceiveId) return []
    const out: FeishuTarget[] = []
    for (const item of rawReceiveId.split(',')) {
        const id = item.trim()
        if (!id) continue
        out.push({
            receiveId: id,
            receiveIdType: inferReceiveIdType(id, explicitType)
        })
    }
    return out
}

function escapeLarkMarkdown(text: string): string {
    return text.replace(/\r\n/g, '\n').trim()
}

function truncateText(text: string, maxLen: number): string {
    const clean = escapeLarkMarkdown(text)
    if (clean.length <= maxLen) return clean
    return `${clean.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`
}

function resolveProjectLabel(session: Session): { project: string; pathNote: string | null } {
    const rawPath = session.metadata?.path?.trim()
    const worktree = session.metadata?.worktree
    let project = 'default'
    if (rawPath) {
        const parts = rawPath.split(/[\\/]/).filter(Boolean)
        project = parts[parts.length - 1] || rawPath
    }
    if (worktree?.branch) {
        project = `${project} (${worktree.branch})`
    } else if (worktree?.name) {
        project = `${project} (${worktree.name})`
    }
    return {
        project,
        pathNote: rawPath ? `目录：${rawPath}` : null
    }
}

function resolveAgentSummary(session: Session): string {
    const agent = getAgentName(session)
    const model = session.model?.trim()
    const effort = session.effort?.trim() || session.modelReasoningEffort?.trim()
    if (!model) return agent
    return effort ? `${agent} · ${model} (${effort})` : `${agent} · ${model}`
}

function buildWebhookSignature(timestampSec: string, secret: string): string {
    const stringToSign = `${timestampSec}\n${secret}`
    return createHmac('sha256', stringToSign).update('').digest('base64')
}

export class FeishuChannel implements NotificationChannel {
    private readonly appId: string | null
    private readonly appSecret: string | null
    private readonly receiveTargets: FeishuTarget[]
    private readonly webhookUrl: string | null
    private readonly webhookSecret: string | null
    private readonly publicUrl: string
    private readonly hostAliases: Map<string, string>
    private readonly apiBase: string
    private readonly visibilityTracker: VisibilityTracker | null
    private readonly backgroundOnly: boolean
    private readonly composer: NativeNotificationComposer

    private cachedToken: { token: string; expiresAtMs: number } | null = null
    private tokenRefreshInFlight: Promise<string> | null = null

    constructor(options: FeishuChannelOptions) {
        this.appId = options.appId?.trim() || null
        this.appSecret = options.appSecret?.trim() || null
        this.receiveTargets = parseReceiveTargets(options.receiveId, options.receiveIdType)
        this.webhookUrl = options.webhookUrl?.trim() || null
        this.webhookSecret = options.webhookSecret?.trim() || null
        this.publicUrl = options.publicUrl
        this.hostAliases = parseHostAliases(options.hostAliases)
        this.apiBase = (options.apiBase?.trim() || DEFAULT_FEISHU_API_BASE).replace(/\/+$/, '')
        this.visibilityTracker = options.visibilityTracker ?? null
        this.backgroundOnly = options.backgroundOnly ?? false
        this.composer = new NativeNotificationComposer(options.store)
    }

    hasDeliveryTarget(): boolean {
        return this.hasAppMode() || Boolean(this.webhookUrl)
    }

    private hasAppMode(): boolean {
        return Boolean(this.appId && this.appSecret && this.receiveTargets.length > 0)
    }

    private resolveServerLabel(session: Session): string {
        const rawHost = session.metadata?.host?.trim()
        if (!rawHost) return 'unknown'
        return this.hostAliases.get(rawHost.toLowerCase()) ?? rawHost
    }

    private buildCard(
        session: Session,
        template: FeishuCardTemplate,
        statusTitle: string,
        detailMarkdown: string
    ): Record<string, unknown> {
        const server = this.resolveServerLabel(session)
        const { project, pathNote } = resolveProjectLabel(session)
        const agentSummary = resolveAgentSummary(session)
        const sessionName = getSessionName(session)
        const sessionUrl = buildSessionUrl(this.publicUrl, session.id)

        const elements: Record<string, unknown>[] = [
            {
                tag: 'div',
                fields: [
                    {
                        is_short: true,
                        text: { tag: 'lark_md', content: `**服务器**\n${server}` }
                    },
                    {
                        is_short: true,
                        text: { tag: 'lark_md', content: `**环境 / 项目**\n${project}` }
                    },
                    {
                        is_short: true,
                        text: { tag: 'lark_md', content: `**Agent / 模型**\n${agentSummary}` }
                    },
                    {
                        is_short: true,
                        text: { tag: 'lark_md', content: `**会话**\n${truncateText(sessionName, 64)}` }
                    }
                ]
            }
        ]

        if (pathNote) {
            elements.push({
                tag: 'note',
                elements: [{ tag: 'plain_text', content: pathNote }]
            })
        }

        const trimmedDetail = truncateText(detailMarkdown, 600)
        if (trimmedDetail) {
            elements.push({ tag: 'hr' })
            elements.push({
                tag: 'markdown',
                content: trimmedDetail
            })
        }

        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: '打开会话' },
                    type: 'primary',
                    url: sessionUrl
                }
            ]
        })

        return {
            config: {
                wide_screen_mode: true,
                enable_forward: true
            },
            header: {
                template,
                title: {
                    tag: 'plain_text',
                    content: `[${server}] ${statusTitle}`
                }
            },
            elements
        }
    }

    async sendReady(session: Session): Promise<void> {
        if (!session.active || this.shouldSuppress(session) || !this.hasDeliveryTarget()) {
            return
        }

        const composed = this.composer.composeReady(session)
        const card = this.buildCard(
            session,
            'green',
            '任务完成 · 等待输入',
            composed.body
        )
        await this.deliverCard(card)
    }

    async sendPermissionRequest(session: Session): Promise<void> {
        if (!session.active || this.shouldSuppress(session) || !this.hasDeliveryTarget()) {
            return
        }

        const composed = this.composer.composePermissionRequest(session)
        const title = composed.type === 'input-request'
            ? '等待用户回答'
            : '需要权限审批'
        const card = this.buildCard(
            session,
            'orange',
            title,
            composed.body
        )
        await this.deliverCard(card)
    }

    async sendSessionCompletion(session: Session, reason: SessionEndReason): Promise<void> {
        if (this.shouldSuppress(session) || !this.hasDeliveryTarget()) {
            return
        }

        const card = this.buildCard(
            session,
            'blue',
            '会话已结束',
            `会话已结束（原因：${reason}）。`
        )
        await this.deliverCard(card)
    }

    async sendModelError(
        session: Session,
        notification: ModelErrorNotification
    ): Promise<ModelErrorSendOutcome> {
        if (!this.hasDeliveryTarget()) {
            return 'unavailable'
        }

        const summaryLines = [
            `**错误类型**：\`${notification.kind}\`${notification.transient ? '（可重试）' : ''}`,
            notification.rawSnippet ? truncateText(notification.rawSnippet, 400) : ''
        ].filter(Boolean)

        const card = this.buildCard(
            session,
            'red',
            '模型异常 · 执行中断',
            summaryLines.join('\n')
        )

        try {
            await this.deliverCard(card)
            return 'delivered'
        } catch (error) {
            console.error('[Feishu] Failed to deliver model error notification:', error)
            return 'failed'
        }
    }

    private shouldSuppress(session: Session): boolean {
        return this.backgroundOnly
            && this.visibilityTracker !== null
            && this.visibilityTracker.hasVisibleConnection(session.namespace)
    }

    private async deliverCard(card: Record<string, unknown>): Promise<void> {
        const errors: string[] = []
        let delivered = 0

        if (this.hasAppMode()) {
            for (const target of this.receiveTargets) {
                try {
                    await this.sendViaOpenApi(target, card)
                    delivered += 1
                } catch (error) {
                    errors.push(error instanceof Error ? error.message : String(error))
                }
            }
        }

        if (this.webhookUrl) {
            try {
                await this.sendViaWebhook(this.webhookUrl, card)
                delivered += 1
            } catch (error) {
                errors.push(error instanceof Error ? error.message : String(error))
            }
        }

        if (delivered === 0 && errors.length > 0) {
            throw new Error(`Feishu delivery failed: ${errors.join('; ')}`)
        }
    }

    private async getTenantAccessToken(forceRefresh = false): Promise<string> {
        if (!this.appId || !this.appSecret) {
            throw new Error('Feishu appId/appSecret not configured')
        }
        const now = Date.now()
        if (!forceRefresh && this.cachedToken && now < this.cachedToken.expiresAtMs) {
            return this.cachedToken.token
        }
        if (!forceRefresh && this.tokenRefreshInFlight) {
            return this.tokenRefreshInFlight
        }

        const task = (async () => {
            const response = await fetch(`${this.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: JSON.stringify({
                    app_id: this.appId,
                    app_secret: this.appSecret
                }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            })
            if (!response.ok) {
                const text = await response.text().catch(() => '')
                throw new Error(`Feishu auth HTTP ${response.status}: ${text}`)
            }
            const data = await response.json() as {
                code?: number
                msg?: string
                tenant_access_token?: string
                expire?: number
            }
            if (data.code !== 0 || !data.tenant_access_token) {
                throw new Error(`Feishu auth error ${data.code}: ${data.msg ?? 'missing token'}`)
            }
            const ttlMs = Math.max(60_000, ((data.expire ?? 7200) * 1000) - TOKEN_REFRESH_MARGIN_MS)
            this.cachedToken = {
                token: data.tenant_access_token,
                expiresAtMs: Date.now() + ttlMs
            }
            return data.tenant_access_token
        })()

        this.tokenRefreshInFlight = task
        try {
            return await task
        } finally {
            if (this.tokenRefreshInFlight === task) {
                this.tokenRefreshInFlight = null
            }
        }
    }

    private async sendViaOpenApi(target: FeishuTarget, card: Record<string, unknown>, retried = false): Promise<void> {
        const token = await this.getTenantAccessToken(retried)
        const url = `${this.apiBase}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(target.receiveIdType)}`
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json; charset=utf-8',
                authorization: `Bearer ${token}`
            },
            body: JSON.stringify({
                receive_id: target.receiveId,
                msg_type: 'interactive',
                content: JSON.stringify(card)
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })

        const payload = await response.json().catch(() => null) as { code?: number; msg?: string } | null
        if (!response.ok) {
            if (!retried && payload?.code && FEISHU_TOKEN_EXPIRED_CODES.has(payload.code)) {
                this.cachedToken = null
                return this.sendViaOpenApi(target, card, true)
            }
            throw new Error(`Feishu OpenAPI HTTP ${response.status}: ${payload?.msg ?? response.statusText}`)
        }
        if (payload && payload.code !== 0) {
            if (!retried && payload.code && FEISHU_TOKEN_EXPIRED_CODES.has(payload.code)) {
                this.cachedToken = null
                return this.sendViaOpenApi(target, card, true)
            }
            throw new Error(`Feishu OpenAPI error ${payload.code}: ${payload.msg ?? 'unknown'}`)
        }
    }

    private async sendViaWebhook(webhookUrl: string, card: Record<string, unknown>): Promise<void> {
        const body: Record<string, unknown> = {
            msg_type: 'interactive',
            card
        }
        if (this.webhookSecret) {
            const timestamp = String(Math.floor(Date.now() / 1000))
            body.timestamp = timestamp
            body.sign = buildWebhookSignature(timestamp, this.webhookSecret)
        }
        const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        const payload = await response.json().catch(() => null) as { code?: number; StatusCode?: number; msg?: string; StatusMessage?: string } | null
        if (!response.ok) {
            throw new Error(`Feishu webhook HTTP ${response.status}: ${payload?.msg ?? payload?.StatusMessage ?? response.statusText}`)
        }
        const code = payload?.code ?? payload?.StatusCode ?? 0
        if (code !== 0) {
            throw new Error(`Feishu webhook error ${code}: ${payload?.msg ?? payload?.StatusMessage ?? 'unknown'}`)
        }
    }
}
