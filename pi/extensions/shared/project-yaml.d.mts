export function parseYaml(source: string): unknown;
export function updateYaml(source: string, changes: Record<string, unknown>): string;
export function completeYaml(source: string, additions: { path: (string | number)[]; value: unknown; comment?: string }[]): string;
