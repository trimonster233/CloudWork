import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import type { RpcGateway } from './rpcGateway'

function createAgyFixture() {
    const store = new Store(':memory:')
    const io = { of: () => ({ to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.getOrCreateMachine('machine-1', { host: 'test', platform: 'linux', happyCliVersion: '0.37.3' }, null, 'default')
    engine.handleMachineAlive({ machineId: 'machine-1', time: Date.now() })

    const source = engine.getOrCreateSession('agy-source', {
        path: '/tmp/work',
        host: 'test',
        machineId: 'machine-1',
        flavor: 'agy',
        agySessionId: 'agy-native-parent',
        agyProtocol: 'acp',
        summary: { text: 'Parent AGY session', updatedAt: Date.now() },
        capabilities: {
            conversationHistory: {
                forkCurrent: true,
                forkAtMessage: true
            }
        },
        conversationHistoryPoints: { u2: true },
        conversationHistoryEntryIds: { u2: 'step-1' },
        agyLastTurnMessageId: 'step-3'
    }, { controlledByUser: false }, 'default', 'gemini-4-neon', 'high')
    engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: false, mode: 'remote' })

    const now = Date.now()
    store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'Turn 1 prompt' } }, 'u1')
    store.messages.markMessagesInvoked(source.id, ['u1'], now - 20)
    store.messages.addMessage(source.id, {
        role: 'agent',
        content: { type: 'output', data: { type: 'agy_message', content: 'Turn 1 reply' } }
    })
    store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'Turn 2 prompt' } }, 'u2')
    store.messages.markMessagesInvoked(source.id, ['u2'], now)
    store.messages.addMessage(source.id, {
        role: 'agent',
        content: { type: 'output', data: { type: 'agy_message', content: 'Turn 2 reply' } }
    })

    const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    return { store, engine, source, rpc }
}

describe('AGY native fork and cross-agent branch in SyncEngine', () => {
    it('forks an active AGY session at tail, binds agySessionId, inherits agyLastTurnMessageId, and waits for session-ready', async () => {
        const { store, engine, source, rpc } = createAgyFixture()
        rpc.forkConversation = async (_sid, payload) => {
            expect(payload).toEqual({})
            return { nativeSessionId: 'agy-native-child-tail' }
        }
        rpc.spawnSession = async (...args) => {
            const flavor = args[2]
            const resumeSessionId = args[8]
            const childId = args[12]!
            expect(flavor).toBe('agy')
            expect(resumeSessionId).toBe('agy-native-child-tail')
            engine.handleSessionAlive({ sid: childId, time: Date.now(), thinking: false, mode: 'remote' })
            engine.handleSessionReady({ sid: childId, time: Date.now() })
            return { type: 'success', sessionId: childId }
        }
        try {
            const result = await engine.forkConversation(source.id, 'default')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)

            const child = engine.getSession(result.sessionId)
            expect(child?.metadata?.flavor).toBe('agy')
            expect(child?.metadata?.agySessionId).toBe('agy-native-child-tail')
            expect(child?.metadata?.agyProtocol).toBe('acp')
            expect(child?.metadata?.agyLastTurnMessageId).toBe('step-3')
            expect(child?.metadata?.conversationHistoryPoints).toEqual({ u2: true })
            expect(child?.metadata?.conversationHistoryEntryIds).toEqual({ u2: 'step-1' })
            expect(child?.metadata?.summary?.text).toBe('Fork: Parent AGY session')
            expect(store.messages.getAllMessages(result.sessionId)).toHaveLength(4)
        } finally {
            engine.stop()
        }
    })

    it('forks an active AGY session at a historical message boundary and inherits that boundary anchor as agyLastTurnMessageId', async () => {
        const { store, engine, source, rpc } = createAgyFixture()
        rpc.forkConversation = async (_sid, payload) => {
            expect(payload).toEqual({ messageLocalId: 'u2' })
            return { nativeSessionId: 'agy-native-child-mid' }
        }
        rpc.spawnSession = async (...args) => {
            const childId = args[12]!
            engine.handleSessionAlive({ sid: childId, time: Date.now(), thinking: false, mode: 'remote' })
            engine.handleSessionReady({ sid: childId, time: Date.now() })
            return { type: 'success', sessionId: childId }
        }
        try {
            const result = await engine.forkConversation(source.id, 'default', 'u2')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)

            const child = engine.getSession(result.sessionId)
            expect(child?.metadata?.agySessionId).toBe('agy-native-child-mid')
            expect(child?.metadata?.agyLastTurnMessageId).toBe('step-1')
            expect(child?.metadata?.conversationHistoryPoints).toEqual({})
            expect(child?.metadata?.conversationHistoryEntryIds).toEqual({})
            // Only Turn 1 user + agent messages remain (strictly before u2)
            expect(store.messages.getAllMessages(result.sessionId)).toHaveLength(2)
        } finally {
            engine.stop()
        }
    })

    it('cleans up failed AGY fork child if spawned process falls back to a different agySessionId', async () => {
        const { engine, source, rpc } = createAgyFixture()
        let spawnedChildId: string | undefined
        rpc.forkConversation = async () => ({ nativeSessionId: 'agy-native-expected' })
        rpc.spawnSession = async (...args) => {
            const childId = args[12]!
            spawnedChildId = childId
            const child = engine.getSession(childId)!
            // Simulate fallback to a brand-new blank session instead of expected forked id
            ;(engine as unknown as { store: Store }).store.sessions.updateSessionMetadata(
                childId,
                { ...child.metadata!, agySessionId: 'agy-native-blank-fallback' },
                child.metadataVersion,
                'default'
            )
            return { type: 'success', sessionId: childId }
        }
        rpc.stopRunnerSession = async () => 'stopped'
        try {
            const result = await engine.forkConversation(source.id, 'default')
            expect(result).toEqual({
                type: 'error',
                message: 'Antigravity fork could not load the forked native session'
            })
            expect(engine.getSession(spawnedChildId!)).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('supports portable branch from AGY source to Codex and from AGY source to AGY with model validation', async () => {
        const { store, engine, source, rpc } = createAgyFixture()
        rpc.listAgyModelsForMachine = async () => ({
            success: true,
            availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }],
            currentModelId: 'gemini-4-neon-high'
        })
        rpc.spawnSession = async (...args) => ({ type: 'success', sessionId: args[17]! })
        try {
            const okBranch = await engine.branchConversation(source.id, 'default', {
                requestId: '11111111-1111-4111-8111-111111111111',
                messageLocalId: 'u2',
                boundary: 'before',
                agent: 'agy',
                model: 'gemini-4-neon-high',
                workspace: 'current',
                instruction: 'Explore alternate idea'
            })
            expect(okBranch.type).toBe('success')
            if (okBranch.type !== 'success') throw new Error(okBranch.message)
            const childPrompt = JSON.stringify(store.messages.getAllMessages(okBranch.sessionId))
            expect(childPrompt).toContain('Turn 1 prompt')
            expect(childPrompt).toContain('Turn 1 reply')
            expect(childPrompt).not.toContain('Turn 2 prompt')

            const badModel = await engine.branchConversation(source.id, 'default', {
                requestId: '22222222-2222-4222-8222-222222222222',
                boundary: 'before',
                agent: 'agy',
                model: 'nonexistent-model',
                workspace: 'current',
                instruction: 'Should reject'
            })
            expect(badModel).toEqual({
                type: 'error',
                message: 'Selected model is not available on the source machine'
            })
        } finally {
            engine.stop()
        }
    })
})
