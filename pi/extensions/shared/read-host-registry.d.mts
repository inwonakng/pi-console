export function registryPath(): string;
export function registryDocument(source: string): { hosts: Record<string, unknown>[] };
export function registryYaml(hosts: unknown[]): string;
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
export function localProjectHub(localOrigins?: readonly string[]): boolean;
export function readHostRegistry(includeLocal?: boolean, localOrigins?: readonly string[]): RegisteredHost[];
