import { ActiveSessionClient, ActiveSessionListener, SessionPresenceRegistry, type PresenceRecord, type ReceivedNotification, type SentNotification, type SessionPresenceCandidate } from "./agents-session-transport.ts";
import { WindowsActiveSessionClient, WindowsActiveSessionListener, WindowsSessionPresenceRegistry, type WindowsSessionBootstrapDiagnosticObserver, type WindowsSessionRegistryPhaseObserver } from "./windows-session-transport.ts";

export interface SessionTransportRegistry {
	list(excludeSessionId?: string): Promise<readonly SessionPresenceCandidate[]>;
	listActivations(excludeSessionId?: string): Promise<readonly PresenceRecord[]>;
	close?(): Promise<void>;
}

export interface SessionTransportListener {
	readonly record?: PresenceRecord;
	readonly registry: SessionTransportRegistry;
	readonly closesRegistry?: boolean;
	start(): Promise<void>;
	close(): Promise<void>;
}

export interface SessionTransportClient {
	close(): void;
	sendNotification(recipientSessionId: string, message: string, options?: { id?: string; expectedActivation?: PresenceRecord; beforeConnect?: () => boolean | Promise<boolean>; signal?: AbortSignal }): Promise<SentNotification>;
}

export interface SessionTransportFactory {
	createRegistry(agentHome: string, observeWindowsPhase?: WindowsSessionRegistryPhaseObserver, observeWindowsBootstrap?: WindowsSessionBootstrapDiagnosticObserver): Promise<SessionTransportRegistry>;
	createListener(registry: SessionTransportRegistry, sessionId: string, onNotification: (notification: ReceivedNotification, signal?: AbortSignal) => Promise<void>): SessionTransportListener;
	createClient(registry: SessionTransportRegistry, sessionId: string): SessionTransportClient;
}

const posixSessionTransport: SessionTransportFactory = {
	createRegistry(agentHome) { return SessionPresenceRegistry.create(agentHome); },
	createListener(registry: SessionPresenceRegistry, sessionId, onNotification) { return Object.assign(new ActiveSessionListener(registry, sessionId, onNotification), { closesRegistry: false }); },
	createClient(registry: SessionPresenceRegistry, sessionId) { return new ActiveSessionClient(registry, sessionId); },
};

const windowsSessionTransport: SessionTransportFactory = {
	createRegistry(agentHome, observeWindowsPhase, observeWindowsBootstrap) { return WindowsSessionPresenceRegistry.create(agentHome, observeWindowsPhase, observeWindowsBootstrap); },
	createListener(registry: WindowsSessionPresenceRegistry, sessionId, onNotification) { return Object.assign(new WindowsActiveSessionListener(registry, sessionId, onNotification), { closesRegistry: true }); },
	createClient(registry: WindowsSessionPresenceRegistry, sessionId) { return new WindowsActiveSessionClient(registry, sessionId); },
};

export function createDefaultSessionTransport(platform: NodeJS.Platform = process.platform): SessionTransportFactory {
	return platform === "win32" ? windowsSessionTransport : posixSessionTransport;
}

export const AGENTS_ORCHESTRATOR_MESSAGE_TYPE = "gentle-agents.orchestrator-message";

export const validTransportSessionId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

export function incomingPeerMessage(notification: ReceivedNotification, recipientSessionId: string, senderLabel: string, recipientLabel: string) {
	const { senderSessionId, id: correlationId, message } = notification;
	return {
		customType: AGENTS_ORCHESTRATOR_MESSAGE_TYPE,
		content: `Session message from ${senderSessionId} (correlation ${correlationId}): ${message}`,
		display: true,
		details: { gentleAgents: { senderSessionId, recipientSessionId, correlationId, direction: "incoming", message, senderLabel, recipientLabel } },
	};
}

export function acceptedPeerMessage(messageId: string, senderSessionId: string, recipientSessionId: string) {
	return `Message ${messageId} from ${senderSessionId} to ${recipientSessionId} accepted for delivery; it is not a delivery or read receipt.`;
}
