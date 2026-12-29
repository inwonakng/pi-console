import { connect } from "node:tls";
import { peerEndpoint, readHostRegistry } from "../../pi/extensions/shared/read-host-registry.mjs";
import { peerFingerprint } from "./peer-trust.js";

// Discovery never sends a client certificate or application data and never grants trust.
export async function matches(remote: string, fingerprint: string): Promise<boolean> {
  const url = new URL(peerEndpoint(remote));
  const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 443),
    minVersion: "TLSv1.3", rejectUnauthorized: false });
  const deadline = setTimeout(() => socket.destroy(), 1500);
  try {
    return await new Promise<boolean>((resolve) => {
      socket.once("secureConnect", () => resolve(peerFingerprint(socket) === fingerprint));
      socket.once("error", () => resolve(false));
      socket.once("close", () => resolve(false));
    });
  } finally { clearTimeout(deadline); socket.destroy(); }
}

// One listener per service process. Keep the YAML spelling so clients can match entries directly.
export let localOrigins: readonly string[] = [];
export const serviceHosts = () => readHostRegistry(false, localOrigins);

export async function discoverLocalOrigins(hostId: string, fingerprint: string): Promise<() => void> {
  let last = "", nextProbe = 0, stopped = false, timer: NodeJS.Timeout;
  async function refresh() {
    try {
      const candidates = readHostRegistry().flatMap(host => host.enabled && host.remote && (!host.hostId || host.hostId === hostId) ? [host.remote] : []);
      const key = JSON.stringify(candidates);
      if (key === last && Date.now() < nextProbe) return;
      const results = await Promise.all(candidates.map(remote => matches(remote, fingerprint)));
      if (stopped) return;
      localOrigins = candidates.filter((_, i) => results[i]);
      last = key;
      nextProbe = Date.now() + 60_000;
    } catch {
      // Registry consumers report invalid configuration; don't retain a stale match.
      last = ""; localOrigins = [];
    } finally {
      if (!stopped) timer = setTimeout(refresh, 2000).unref();
    }
  }
  await refresh();
  return () => { stopped = true; clearTimeout(timer); localOrigins = []; };
}
