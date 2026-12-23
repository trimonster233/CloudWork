import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { Session } from '../sync/syncEngine'
import { FeishuChannel, inferReceiveIdType, parseHostAliases } from './channel'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-feishu-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1000,
        updatedAt: 2000,
        active: true,
        activeAt: 2000,
        metadata: {
            host: 'gpu-node-01.internal',
            path: '/srv/projects/voice-design',
            flavor: 'agy',
            summary: { text: '训练实验对比', updatedAt: 2000 },
            worktree: {
                isWorktree: true,
                basePath: '/srv/projects/voice-design',
                name: 'exp-v2',
                branch: 'feat/tag-v2',
                worktreePath: '/srv/projects/voice-design'
            }
        },
        metadataVersion: 1,
        agentState: {
            controlledByUser: false,
            requests: {}
        },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        todos: [],
        model: 'gemini-4-neon',
        effort: 'xhigh',
        ...overrides
    } as Session
}

describe('FeishuChannel helpers', () => {
    it('parses host aliases case-insensitively', () => {
        const aliases = parseHostAliases('Workstation-A=devbox, gpu-node-01.internal=gpu-01')
        expect(aliases.get('workstation-a')).toBe('devbox')
        expect(aliases.get('gpu-node-01.internal')).toBe('gpu-01')
    })

    it('infers receive_id_type from Feishu id prefixes', () => {
        expect(inferReceiveIdType('ou_abc123')).toBe('open_id')
        expect(inferReceiveIdType('oc_group456')).toBe('chat_id')
        expect(inferReceiveIdType('on_union789')).toBe('union_id')
        expect(inferReceiveIdType('user@example.com')).toBe('email')
        expect(inferReceiveIdType('ou_abc123', 'user_id')).toBe('user_id')
    })
})

describe('FeishuChannel', () => {
    const originalFetch = globalThis.fetch

    beforeEach(() => {
        globalThis.fetch = originalFetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('sends Open API interactive card with server alias, project/worktree, agent/model, and caches token', async () => {
        const calls: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = []
        globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input)
            const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
            const headers = (init?.headers ?? {}) as Record<string, string>
            calls.push({ url, body, auth: headers.authorization })

            if (url.includes('/tenant_access_token/internal')) {
                return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok-123', expire: 7200 }), { status: 200 })
            }
            return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_1' } }), { status: 200 })
        }) as unknown as typeof fetch

        const channel = new FeishuChannel({
            appId: 'cli_test_app',
            appSecret: 'secret_test',
            receiveId: 'ou_user_1',
            publicUrl: 'https://hapi.example.com',
            hostAliases: 'gpu-node-01.internal=gpu-01'
        })

        const session = makeSession()
        await channel.sendReady(session)
        await channel.sendSessionCompletion(session, 'completed')

        // 1 auth call (cached) + 2 message calls
        expect(calls).toHaveLength(3)
        expect(calls[0].url).toBe('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal')
        expect(calls[1].url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id')
        expect(calls[1].auth).toBe('Bearer tok-123')
        expect(calls[1].body.receive_id).toBe('ou_user_1')
        expect(calls[1].body.msg_type).toBe('interactive')

        const card = JSON.parse(String(calls[1].body.content)) as {
            header: { template: string; title: { tag: string; content: string } }
            elements: Array<Record<string, unknown>>
        }
        expect(card.header.template).toBe('green')
        expect(card.header.title.content).toBe('[gpu-01] 任务完成 · 等待输入')
        const rawCard = JSON.stringify(card)
        expect(rawCard).toContain('gpu-01')
        expect(rawCard).toContain('voice-design (feat/tag-v2)')
        expect(rawCard).toContain('/srv/projects/voice-design')
        expect(rawCard).toContain('gemini-4-neon (xhigh)')
        expect(rawCard).toContain('https://hapi.example.com/sessions/sess-feishu-1')
    })

    it('retries once when Feishu reports expired tenant_access_token', async () => {
        let authCount = 0
        let msgCount = 0
        globalThis.fetch = mock(async (input: string | URL | Request) => {
            const url = String(input)
            if (url.includes('/tenant_access_token/internal')) {
                authCount += 1
                return new Response(JSON.stringify({ code: 0, tenant_access_token: `tok-${authCount}`, expire: 7200 }), { status: 200 })
            }
            msgCount += 1
            if (msgCount === 1) {
                return new Response(JSON.stringify({ code: 99991663, msg: 'token expired' }), { status: 200 })
            }
            return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_retry_ok' } }), { status: 200 })
        }) as unknown as typeof fetch

        const channel = new FeishuChannel({
            appId: 'cli_test_app',
            appSecret: 'secret_test',
            receiveId: 'ou_user_1',
            publicUrl: 'https://hapi.example.com'
        })

        await channel.sendReady(makeSession())
        expect(authCount).toBe(2)
        expect(msgCount).toBe(2)
    })

    it('sends signed interactive card in custom webhook mode and handles permission + model error', async () => {
        const bodies: Array<Record<string, unknown>> = []
        globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
            bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
            return new Response(JSON.stringify({ code: 0 }), { status: 200 })
        }) as unknown as typeof fetch

        const channel = new FeishuChannel({
            webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
            webhookSecret: 'hook-secret',
            publicUrl: 'https://hapi.example.com',
            hostAliases: 'Workstation-A=devbox'
        })

        const permSession = makeSession({
            metadata: {
                host: 'Workstation-A',
                path: '/home/dev/project/hapi-custom',
                flavor: 'agy',
                summary: { text: 'Fork test', updatedAt: 2000 }
            },
            agentState: {
                controlledByUser: false,
                requests: {
                    'req-1': {
                        tool: 'Bash',
                        arguments: { command: 'rm -rf /tmp/test' },
                        createdAt: 2000
                    }
                }
            }
        })
        await channel.sendPermissionRequest(permSession)
        const errOutcome = await channel.sendModelError(permSession, {
            kind: 'quota_exhausted',
            transient: false,
            rawSnippet: 'Quota exceeded',
            priorAssistantClaimsDone: false,
            eventId: 'ev-1',
            atTs: 3000
        })

        expect(errOutcome).toBe('delivered')
        expect(bodies).toHaveLength(2)
        expect(typeof bodies[0].timestamp).toBe('string')
        expect(typeof bodies[0].sign).toBe('string')
        expect((bodies[0].card as { header: { template: string; title: { tag: string; content: string } } }).header).toEqual({
            template: 'orange',
            title: { tag: 'plain_text', content: '[devbox] 需要权限审批' }
        })
        expect((bodies[1].card as { header: { template: string; title: { tag: string; content: string } } }).header).toEqual({
            template: 'red',
            title: { tag: 'plain_text', content: '[devbox] 模型异常 · 执行中断' }
        })
    })

    it('suppresses ready/permission notifications in backgroundOnly mode when a client is visible', async () => {
        const fetchMock = mock(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }))
        globalThis.fetch = fetchMock as unknown as typeof fetch

        const channel = new FeishuChannel({
            webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
            publicUrl: 'https://hapi.example.com',
            backgroundOnly: true,
            visibilityTracker: { hasVisibleConnection: () => true } as never
        })

        await channel.sendReady(makeSession())
        await channel.sendPermissionRequest(makeSession())
        expect(fetchMock).not.toHaveBeenCalled()
    })
})
