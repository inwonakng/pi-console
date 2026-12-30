export function registryPath(): string;
export function registryDocument(source: string): { hosts: Record<string, unknown>[] };
export function registryYaml(hosts: unknown[]): string;
export const defaultHostPort: number;
export function endpointFields(origin: string): { endpoint: string; port?: number };
export function hostOrigin(endpoint: unknown, port?: unknown): string;
export function peerEndpoint(value: unknown): string;
