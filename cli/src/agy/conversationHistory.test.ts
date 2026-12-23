import { describe, expect, it, vi } from 'vitest';
import type { AcpSdkBackend } from '@/agent/backends/acp/AcpSdkBackend';
import { AgyConversationHistory } from './conversationHistory';

function makeMockBackend(opts: {
    supportsFork?: boolean;
    forkSession?: ReturnType<typeof vi.fn>;
} = {}) {
    const forkSession = opts.forkSession ?? vi.fn().mockResolvedValue('agy-child-1');
    const backend = {
        supportsSessionFork: () => opts.supportsFork ?? true,
        forkSession
    } as unknown as AcpSdkBackend;
    return { backend, forkSession };
}

describe('AgyConversationHistory', () => {
    it('advertises forkCurrent and forkAtMessage when backend supports session/fork', async () => {
        const { backend } = makeMockBackend({ supportsFork: true });
        const publish = vi.fn().mockResolvedValue(undefined);
        const history = new AgyConversationHistory(() => backend);
        history.setPublishCapabilities(publish);
        history.setSession('agy-parent-1', '/tmp/work');

        await history.syncCapabilitiesFromBackend();

        expect(history.getCapabilitiesForMetadata()?.conversationHistory).toEqual({
            forkCurrent: true,
            forkAtMessage: true
        });
        expect(publish).toHaveBeenCalledTimes(1);
    });

    it('marks fork unsupported when older agy does not advertise session/fork', async () => {
        const { backend } = makeMockBackend({ supportsFork: false });
        const history = new AgyConversationHistory(() => backend);
        history.setSession('agy-parent-1', '/tmp/work');

        await history.syncCapabilitiesFromBackend();

        expect(history.getCapabilitiesForMetadata()).toBeUndefined();
        await expect(history.fork()).rejects.toThrow('Fork current is not supported');
    });

    it('forks current session tail and preserves session meta', async () => {
        const { backend, forkSession } = makeMockBackend({ supportsFork: true });
        const history = new AgyConversationHistory(() => backend);
        history.setSession(
            'agy-parent-1',
            '/tmp/work',
            [{ name: 'hapi', command: 'hapi', args: ['mcp'], env: [] }],
            () => ({ antigravity: { systemPrompt: { append: 'extra' } } })
        );
        await history.syncCapabilitiesFromBackend();

        const result = await history.fork();

        expect(result).toEqual({ nativeSessionId: 'agy-child-1' });
        expect(forkSession).toHaveBeenCalledWith({
            sessionId: 'agy-parent-1',
            cwd: '/tmp/work',
            mcpServers: [{ name: 'hapi', command: 'hapi', args: ['mcp'], env: [] }],
            meta: { antigravity: { systemPrompt: { append: 'extra' } } }
        });
    });

    it('maps user turn localId to previous completed turn messageId for exact mid-conversation fork', async () => {
        const { backend, forkSession } = makeMockBackend({ supportsFork: true });
        const history = new AgyConversationHistory(() => backend);
        history.setSession('agy-parent-1', '/tmp/work');
        await history.syncCapabilitiesFromBackend();

        // Turn 1: no prior turn -> not a historical fork anchor
        expect(history.rememberTurnStart('u1')).toBe(false);
        expect(history.recordCompletedTurnMessageId('step-1')).toBe(true);

        // Turn 2: anchored to Turn 1's last messageId ('step-1')
        expect(history.rememberTurnStart('u2')).toBe(true);
        expect(history.recordCompletedTurnMessageId('step-3')).toBe(true);

        // Turn 3: anchored to Turn 2's last messageId ('step-3')
        expect(history.rememberTurnStart('u3')).toBe(true);

        expect(history.getHistoryPoints()).toEqual({ u2: true, u3: true });
        expect(history.getHistoryEntryIds()).toEqual({ u2: 'step-1', u3: 'step-3' });

        const result = await history.fork('u2');
        expect(result).toEqual({ nativeSessionId: 'agy-child-1' });
        expect(forkSession).toHaveBeenCalledWith({
            sessionId: 'agy-parent-1',
            cwd: '/tmp/work',
            mcpServers: [],
            meta: {
                jetbrains: {
                    air: {
                        fork: {
                            messageId: 'step-1'
                        }
                    }
                }
            }
        });
    });

    it('restores entry ids and last turn messageId from persisted metadata across restarts', async () => {
        const { backend, forkSession } = makeMockBackend({ supportsFork: true });
        const history = new AgyConversationHistory(() => backend);
        history.setSession('agy-resumed', '/tmp/work');
        history.restoreFromMetadata({
            path: '/tmp/work',
            host: 'test',
            conversationHistoryEntryIds: { u2: 'step-1' },
            agyLastTurnMessageId: 'step-3'
        });
        await history.syncCapabilitiesFromBackend();

        // Next user turn after resume is immediately anchored to step-3
        expect(history.rememberTurnStart('u3')).toBe(true);
        expect(history.getHistoryEntryIds()).toEqual({ u2: 'step-1', u3: 'step-3' });

        await history.fork('u3');
        expect(forkSession).toHaveBeenCalledWith({
            sessionId: 'agy-resumed',
            cwd: '/tmp/work',
            mcpServers: [],
            meta: {
                jetbrains: {
                    air: {
                        fork: {
                            messageId: 'step-3'
                        }
                    }
                }
            }
        });
    });

    it('rejects busy session, missing history point, and downgrades on -32601', async () => {
        const forkSession = vi.fn().mockRejectedValue(new Error('JSON-RPC error -32601: Method not found'));
        const { backend } = makeMockBackend({ supportsFork: true, forkSession });
        const history = new AgyConversationHistory(() => backend);
        history.setSession('agy-parent-1', '/tmp/work');
        await history.syncCapabilitiesFromBackend();

        history.setBusy(true);
        await expect(history.fork()).rejects.toThrow('Session is busy');
        history.setBusy(false);

        await expect(history.fork('missing-local-id')).rejects.toThrow('No native history point for message missing-local-id');

        await expect(history.fork()).rejects.toThrow('-32601');
        expect(history.getCapabilitiesForMetadata()).toBeUndefined();
    });
});
