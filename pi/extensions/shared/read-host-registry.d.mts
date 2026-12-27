export interface RegisteredHost {
	key: string;
	alias: string;
	enabled: boolean;
	hostId?: string;
	remote?: string;
	root?: string;
}
export function localProjectHub(channel: "stable" | "dev"): boolean;
export function readHostRegistry(channel: "stable" | "dev", includeLocal?: boolean): RegisteredHost[];
