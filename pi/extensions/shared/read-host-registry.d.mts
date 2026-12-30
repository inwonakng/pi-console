export function registryPath(): string;
export function registryDocument(source: string): { hosts: Record<string, unknown>[] };
export function registryYaml(hosts: unknown[]): string;
export function peerEndpoint(value: unknown): string;
