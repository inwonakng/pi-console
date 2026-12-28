export interface PeerPermissions { sessions: boolean; projects: boolean; bash: boolean; browserPairing: boolean }
export const DEFAULT_PEER_PERMISSIONS: Readonly<PeerPermissions>;
export function peerEndpoint(value: unknown): string;
export function persistPeerPermissions(channel: "stable" | "dev", endpoint: string): void;
export function clearPeerIdentity(channel: "stable" | "dev", endpoint: string): void;
export interface RegisteredHost {
	key: string;
	alias: string;
	enabled: boolean;
	hostId?: string;
	remote?: string;
	permissions?: PeerPermissions;
	root?: string;
}
export function localProjectHub(channel: "stable" | "dev"): boolean;
export function readHostRegistry(channel: "stable" | "dev", includeLocal?: boolean): RegisteredHost[];
