export function peerEndpoint(value: unknown): string;
export function clearPeerIdentity(endpoint: string): void;
export interface RegisteredHost {
	key: string;
	alias: string;
	enabled: boolean;
	hostId?: string;
	remote?: string;
	root?: string;
}
export function localProjectHub(): boolean;
export function readHostRegistry(includeLocal?: boolean): RegisteredHost[];
