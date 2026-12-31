import { execFile } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { ClientRequestArgs } from "node:http";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import { syncDirectory } from "./catalog-storage.js";
import { digest, memberOf, otherHosts, requireNetwork } from "./network.js";

/** Names the network a peer dials as a member of, so that its hub can tell a removed member from a stranger. */
export const NETWORK_HEADER = "x-ubipi-network";
export type PeerIdentity = { cert: string; key: string; fingerprint: string };
export type PeerIdentification = { hostId: string; fingerprint: string; statusOnly?: boolean };
export type TrustedPeer = PeerIdentification & { endpoint: string };
const identityFile = (root: string) => join(root, "peer-identity.pem");

function readPrivate(path: string, root: string): string | undefined {
  const directory = lstatSync(root);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o077) throw new Error("Peer profile must be private and owned by this user");
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 1024 * 1024) throw new Error("Invalid private peer state: " + path);
  return readFileSync(path, "utf8");
}

export function loadIdentity(root: string): PeerIdentity | undefined {
  const content = readPrivate(identityFile(root), root);
  if (content === undefined) return;
  const cert = /^-----BEGIN CERTIFICATE-----\r?\n[\s\S]+?-----END CERTIFICATE-----/m.exec(content)?.[0];
  const key = /^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+?-----END PRIVATE KEY-----/m.exec(content)?.[0];
  if (!key || !cert) throw new Error("Invalid peer TLS identity; refusing to replace it");
  return { cert, key, fingerprint: digest(new X509Certificate(cert).raw) };
}

/** Not saved: a member must not replace the identity the others know without the user's decision. */
export async function createIdentity(root: string): Promise<PeerIdentity> {
  const temporary = await mkdtemp(join(root, ".peer-identity-"));
  const keyFile = join(temporary, "key.pem"), certFile = join(temporary, "cert.pem");
  try {
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-sha256", "-days", "3650", "-subj", "/CN=ubipi/", "-keyout", keyFile, "-out", certFile]);
    const cert = await readFile(certFile, "utf8"), key = await readFile(keyFile, "utf8");
    return { cert, key, fingerprint: digest(new X509Certificate(cert).raw) };
  } catch (error) { throw new Error("Could not create the peer TLS identity; ensure openssl is installed", { cause: error }); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}

/** Never overwrites an existing key or certificate. */
export async function saveIdentity(root: string, { cert, key }: PeerIdentity): Promise<void> {
  const temporary = join(root, `.peer-identity-${randomUUID()}.pem`);
  try {
    await writeFile(temporary, cert + key, { mode: 0o600, flag: "wx", flush: true });
    await link(temporary, identityFile(root));
    await syncDirectory(root);
  } finally { await rm(temporary, { force: true }); }
}

export function peerFingerprint(socket: TLSSocket): string | undefined {
  const raw = socket.getPeerCertificate()?.raw;
  if (!raw) return;
  const cert = new X509Certificate(raw), now = Date.now();
  if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) return;
  return digest(raw);
}

/** Whether the machine with this certificate answers at an address. Sends no client certificate and grants nothing. */
export async function answersAt(origin: string, fingerprint: string): Promise<boolean> {
  const url = new URL(origin);
  const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 443), minVersion: "TLSv1.3", rejectUnauthorized: false });
  const deadline = setTimeout(() => socket.destroy(), 5000);
  try {
    return await new Promise<boolean>((resolve) => {
      socket.once("secureConnect", () => resolve(peerFingerprint(socket) === fingerprint));
      socket.once("error", () => resolve(false));
      socket.once("close", () => resolve(false));
    });
  } finally { clearTimeout(deadline); socket.destroy(); }
}

/** Pin verification happens before ws gets a socket on which to write an Upgrade. The cert is
 * intentionally self-issued; TLS still proves possession of its private key. */
export function peerConnection(origin: string, identity: PeerIdentity, verify: (fingerprint: string) => void) {
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const create = (_options: unknown, callback: (error: Error | null, socket?: TLSSocket) => void): void => {
    const socket = connect({ host, port: Number(url.port || 443), cert: identity.cert, key: identity.key,
      minVersion: "TLSv1.3", rejectUnauthorized: false });
    let done = false;
    const complete = (error: Error | null) => {
      if (done) return;
      done = true; clearTimeout(deadline);
      if (error) { callback(error); socket.destroy(); }
      else callback(null, socket);
    };
    const deadline = setTimeout(() => complete(new Error("Peer TLS handshake timed out")), 9500);
    socket.on("error", complete);
    socket.once("close", () => complete(new Error("Peer TLS connection closed")));
    socket.once("secureConnect", () => {
      try {
        const fingerprint = peerFingerprint(socket);
        if (!fingerprint) throw new Error("Peer TLS certificate is missing or expired");
        verify(fingerprint);
        complete(null);
      } catch (error) { complete(error as Error); }
    });
  };
  // ClientRequest also supports async createConnection(options, callback), but
  // its declaration only includes the synchronous net.createConnection overload.
  return create as unknown as NonNullable<ClientRequestArgs["createConnection"]>;
}

/** `target` is a member's host ID or address. Trust is its entry in this profile's network.json, checked again by `current`.
 * `address`: dial it there instead, still with the identity it is known by. */
export function outboundPeer(root: string, target: string, address?: string): { identity: PeerIdentity; peer: TrustedPeer; group: string; current: () => boolean } {
  const identity = loadIdentity(root);
  if (!identity) throw new Error("This machine's peer identity is missing; restore peer-identity.pem or leave the network");
  const usable = (wanted: string): TrustedPeer | undefined => {
    const network = requireNetwork(root);
    if (memberOf(network.registry, network.hostId)?.fingerprint !== identity.fingerprint) throw new Error("This machine's peer identity changed; restore peer-identity.pem or leave the network");
    const host = otherHosts(network).find(({ hostId, remote }) => hostId === wanted || remote === wanted);
    return host?.enabled ? { endpoint: host.remote, hostId: host.hostId, fingerprint: host.fingerprint } : undefined;
  };
  const peer = usable(/^https?:/i.test(target) ? peerEndpoint(target) : target);
  if (!peer) throw new Error("This host is not an enabled member of the network");
  return { identity, peer: { ...peer, endpoint: address ?? peer.endpoint }, group: requireNetwork(root).registry.group, current: () => {
    try { const latest = usable(peer.hostId); return latest?.fingerprint === peer.fingerprint && [peer.endpoint, address].includes(latest.endpoint); }
    catch { return false; }
  } };
}

/** Who may connect: the other enabled members in network.json, read again on each admission. */
export class PeerTrust {
  constructor(private readonly root: string, readonly identity: PeerIdentity) {}

  allows(peer: PeerIdentification, statusOnly = false): boolean {
    const current = this.incoming(peer.fingerprint);
    return current?.hostId === peer.hostId && (statusOnly || !current.statusOnly);
  }

  incoming(fingerprint: string): PeerIdentification | undefined {
    try {
      const network = requireNetwork(this.root);
      const host = otherHosts(network).find(item => item.enabled && item.fingerprint === fingerprint);
      if (host && !network.previous?.waiting) return { hostId: host.hostId, fingerprint };
      const old = network.previous?.registry.members.find(m => m.hostId !== network.hostId && m.enabled !== false && m.fingerprint === fingerprint);
      const limited = old ?? host;
      return limited && { hostId: limited.hostId, fingerprint, statusOnly: true };
    } catch { /* Unreadable network state grants no access. */ }
  }
}
