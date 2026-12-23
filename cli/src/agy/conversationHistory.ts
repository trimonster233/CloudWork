import type { AcpSdkBackend } from '@/agent/backends/acp/AcpSdkBackend';
import type { McpServerStdio } from '@/agent/types';
import type { Metadata } from '@/api/types';
import {
    AGY_CONVERSATION_HISTORY_INITIAL,
    markSupported,
    markUnsupported,
    toConversationHistoryCapabilities,
    type ConversationHistoryCapabilityStates
} from '@hapi/protocol/conversationHistory';
import type { ForkConversationRpcResult } from '@hapi/protocol/apiTypes';

function isMethodNotFound(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /method not found|-32601/i.test(message);
}

export class AgyConversationHistory {
    private states: ConversationHistoryCapabilityStates = { ...AGY_CONVERSATION_HISTORY_INITIAL };
    private sessionId: string | null = null;
    private cwd: string | null = null;
    private mcpServers: McpServerStdio[] = [];
    private getSessionMeta: ((backend: AcpSdkBackend) => Record<string, unknown> | undefined) | null = null;
    private readonly anchorMessageIdByLocalId = new Map<string, string>();
    private lastCompletedTurnMessageId: string | null = null;
    private busy = false;
    private publishCapabilities: (() => Promise<void>) | null = null;

    constructor(private readonly getBackend: () => AcpSdkBackend | null) {}

    setPublishCapabilities(fn: () => Promise<void>): void {
        this.publishCapabilities = fn;
    }

    setBusy(busy: boolean): void {
        this.busy = busy;
    }

    setSession(
        sessionId: string | null,
        cwd: string | null,
        mcpServers: McpServerStdio[] = [],
        getSessionMeta?: (backend: AcpSdkBackend) => Record<string, unknown> | undefined
    ): void {
        this.sessionId = sessionId;
        this.cwd = cwd;
        this.mcpServers = mcpServers;
        this.getSessionMeta = getSessionMeta ?? null;
    }

    resetSessionHistory(): void {
        this.anchorMessageIdByLocalId.clear();
        this.lastCompletedTurnMessageId = null;
    }

    restoreFromMetadata(metadata: Metadata | null | undefined): void {
        if (!metadata) return;
        const entryIds = metadata.conversationHistoryEntryIds;
        if (entryIds) {
            for (const [localId, messageId] of Object.entries(entryIds)) {
                if (typeof localId === 'string' && localId.length > 0 && typeof messageId === 'string' && messageId.length > 0) {
                    this.anchorMessageIdByLocalId.set(localId, messageId);
                }
            }
        }
        if (typeof metadata.agyLastTurnMessageId === 'string' && metadata.agyLastTurnMessageId.length > 0) {
            this.lastCompletedTurnMessageId = metadata.agyLastTurnMessageId;
        }
    }

    /**
     * HAPI historical fork excludes `messageLocalId` and everything after it,
     * whereas `agy acp` `session/fork` with `_meta.jetbrains.air.fork.messageId`
     * branches AFTER the turn containing `messageId`. Binding the new user
     * prompt's `localId` to the previous completed turn's last ACP `messageId`
     * aligns the two boundaries 1:1.
     */
    rememberTurnStart(localId: string | undefined): boolean {
        if (!localId || !this.lastCompletedTurnMessageId) return false;
        const prev = this.anchorMessageIdByLocalId.get(localId);
        if (prev === this.lastCompletedTurnMessageId) return false;
        this.anchorMessageIdByLocalId.set(localId, this.lastCompletedTurnMessageId);
        return true;
    }

    recordCompletedTurnMessageId(messageId: string | null | undefined): boolean {
        if (!messageId || messageId.length === 0) return false;
        if (this.lastCompletedTurnMessageId === messageId) return false;
        this.lastCompletedTurnMessageId = messageId;
        return true;
    }

    getLastCompletedTurnMessageId(): string | null {
        return this.lastCompletedTurnMessageId;
    }

    getCapabilitiesForMetadata(): Metadata['capabilities'] {
        const conversationHistory = toConversationHistoryCapabilities(this.states);
        return conversationHistory ? { conversationHistory } : undefined;
    }

    getHistoryPoints(): Record<string, true> {
        const points: Record<string, true> = {};
        for (const localId of this.anchorMessageIdByLocalId.keys()) {
            points[localId] = true;
        }
        return points;
    }

    getHistoryEntryIds(): Record<string, string> {
        const entryIds: Record<string, string> = {};
        for (const [localId, messageId] of this.anchorMessageIdByLocalId.entries()) {
            entryIds[localId] = messageId;
        }
        return entryIds;
    }

    async syncCapabilitiesFromBackend(): Promise<void> {
        const backend = this.getBackend();
        if (!backend) return;
        const supported = typeof backend.supportsSessionFork === 'function' && backend.supportsSessionFork();
        if (supported) {
            this.states = markSupported(this.states, 'forkCurrent');
            this.states = markSupported(this.states, 'forkAtMessage');
        } else {
            this.states = markUnsupported(this.states, 'forkCurrent');
            this.states = markUnsupported(this.states, 'forkAtMessage');
        }
        await this.publishCapabilities?.();
    }

    async fork(messageLocalId?: string): Promise<ForkConversationRpcResult> {
        if (this.busy) throw new Error('Session is busy');
        const backend = this.getBackend();
        const sessionId = this.sessionId;
        const cwd = this.cwd;
        if (!backend || !sessionId || !cwd) {
            throw new Error('Antigravity session is not ready');
        }
        if (typeof backend.forkSession !== 'function') {
            throw new Error('Antigravity ACP backend does not support session/fork');
        }

        const baseMeta = this.getSessionMeta?.(backend);
        let meta: Record<string, unknown> | undefined = baseMeta ? { ...baseMeta } : undefined;

        if (messageLocalId) {
            if (this.states.forkAtMessage === 'unsupported') {
                throw new Error('Historical fork is not supported');
            }
            const anchorMessageId = this.anchorMessageIdByLocalId.get(messageLocalId);
            if (!anchorMessageId) {
                throw new Error(`No native history point for message ${messageLocalId}`);
            }
            meta = {
                ...(meta ?? {}),
                jetbrains: {
                    air: {
                        fork: {
                            messageId: anchorMessageId
                        }
                    }
                }
            };
        } else if (this.states.forkCurrent === 'unsupported') {
            throw new Error('Fork current is not supported');
        }

        try {
            const nativeSessionId = await backend.forkSession({
                sessionId,
                cwd,
                mcpServers: this.mcpServers,
                ...(meta ? { meta } : {})
            });
            this.states = markSupported(this.states, 'forkCurrent');
            if (messageLocalId) {
                this.states = markSupported(this.states, 'forkAtMessage');
            }
            await this.publishCapabilities?.();
            return { nativeSessionId };
        } catch (error) {
            if (isMethodNotFound(error)) {
                this.states = markUnsupported(this.states, 'forkCurrent');
                this.states = markUnsupported(this.states, 'forkAtMessage');
                await this.publishCapabilities?.();
            }
            throw error;
        }
    }
}
