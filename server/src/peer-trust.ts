import { execFile } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { ClientRequestArgs } from "node:http";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { peerEndpoint, readHostRegistry, type PeerPermissions, type RegisteredHost } from "../../pi/extensions/shared/read-host-registry.mjs";
import { object } from "./pi-records.js";
import type { Channel } from "./session-catalog.js";

export const validHostId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const isFingerprint = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const digest = (raw: Buffer): string => createHash("sha256").update(raw).digest("hex");
type Identity = { cert: string; key: string; fingerprint: string };
export type TrustedPeer = { endpoint: string; hostId: string; fingerprint: string };
const identityFile = (root: string) => join(root, "peer-identity.pem");
const trustFile = (root: string) => join(root, "peer-trust.json");

function readPrivate(path: string, root: string): string | undefined {
  const directory = lstatSync(root);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o077) throw new Error("Peer profile must be private and owned by this user");
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 1024 * 1024) throw new Error("Invalid private peer state: " + path);
  return readFileSync(path, "utf8");
}

function loadIdentity(root: string): Identity | undefined {
  const content = readPrivate(identityFile(root), root);
  if (content === undefined) return;
  const cert = /^-----BEGIN CERTIFICATE-----\r?\n[\s\S]+?-----END CERTIFICATE-----/m.exec(content)?.[0];
  const key = /^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+?-----END PRIVATE KEY-----/m.exec(content)?.[0];
  if (!key || !cert) throw new Error("Invalid peer TLS identity; refusing to replace it");
  return { cert, key, fingerprint: digest(new X509Certificate(cert).raw) };
}

/** The catalog owner creates the identity once. Never overwrite an existing key or certificate. */
export async function openPeerIdentity(root: string): Promise<Identity> {
  const existing = loadIdentity(root);
  if (existing) return existing;
  if (readPrivate(trustFile(root), root) !== undefined) throw new Error("Peer identity is missing but trust remains; restore the original identity or explicitly remove trust before replacing it");
  const temporary = await mkdtemp(join(root, ".peer-identity-"));
  const key = join(temporary, "key.pem"), cert = join(temporary, "cert.pem"), bundle = join(temporary, "identity.pem");
  try {
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-sha256", "-days", "3650", "-subj", "/CN=pi-console/", "-keyout", key, "-out", cert]);
    await writeFile(bundle, Buffer.concat([await readFile(cert), await readFile(key)]), { mode: 0o600, flag: "wx", flush: true });
    try { await link(bundle, identityFile(root)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    return loadIdentity(root)!;
  } catch (error) { throw new Error("Could not create the peer TLS identity; ensure openssl is installed", { cause: error }); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}

function trust(root: string, channel: Channel, identity: Identity, hostId?: string): TrustedPeer[] {
  const source = readPrivate(trustFile(root), root);
  if (source === undefined) return [];
  const data: unknown = JSON.parse(source);
  if (!object(data) || data.version !== 1 || data.channel !== channel || data.localFingerprint !== identity.fingerprint
    || !validHostId(data.hostId) || hostId !== undefined && data.hostId !== hostId
    || !Array.isArray(data.peers) || Object.keys(data).length !== 5) throw new Error("Invalid peer trust for this service profile/channel");
  const endpoints = new Set<string>(), ids = new Set<string>(), fingerprints = new Set<string>();
  for (const peer of data.peers) {
    if (!object(peer) || Object.keys(peer).length !== 3 || typeof peer.endpoint !== "string" || peer.endpoint !== peerEndpoint(peer.endpoint)
      || !validHostId(peer.hostId) || peer.hostId === data.hostId || !isFingerprint(peer.fingerprint) || peer.fingerprint === identity.fingerprint
      || endpoints.has(peer.endpoint) || ids.has(peer.hostId) || fingerprints.has(peer.fingerprint)) throw new Error("Invalid or duplicate peer trust record");
    endpoints.add(peer.endpoint); ids.add(peer.hostId); fingerprints.add(peer.fingerprint);
  }
  return data.peers as TrustedPeer[];
}

function registered(channel: Channel, endpoint: string): RegisteredHost | undefined {
  return readHostRegistry(channel).find((host) => host.remote !== undefined && peerEndpoint(host.remote) === endpoint);
}

export function peerFingerprint(socket: TLSSocket): string | undefined {
  const raw = socket.getPeerCertificate()?.raw;
  if (!raw) return;
  const cert = new X509Certificate(raw), now = Date.now();
  if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) return;
  return digest(raw);
}

/** Pin verification happens before ws gets a socket on which to write an Upgrade. The cert is
 * intentionally self-issued; TLS still proves possession of its private key. */
export function peerConnection(origin: string, identity: Identity, verify: (fingerprint: string) => void) {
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

export function outboundPeer(root: string, channel: Channel, endpoint: string): { identity: Identity; peer: TrustedPeer; current: () => boolean } {
  const identity = loadIdentity(root);
  if (!identity) throw new Error("Local peer identity is missing; start the local server and pair in :PiHosts");
  const usable = () => {
    const entry = registered(channel, endpoint);
    const peer = trust(root, channel, identity).find((item) => item.endpoint === endpoint);
    return entry?.enabled && peer && (!entry.hostId || entry.hostId === peer.hostId) ? peer : undefined;
  };
  const peer = usable();
  if (!peer) throw new Error("Host is unpaired, disabled or has a conflicting identity pin; use :PiHosts on both hosts");
  return { identity, peer, current: () => {
    try { const latest = usable(); return latest?.fingerprint === peer.fingerprint && latest.hostId === peer.hostId; }
    catch { return false; }
  } };
}

/** Only the local owner writes trust. Registry grants are read independently on each admission. */
export class PeerTrust {
  constructor(private readonly root: string, readonly channel: Channel, private readonly hostId: string, readonly identity: Identity) {}

  private entries(): TrustedPeer[] { return trust(this.root, this.channel, this.identity, this.hostId); }

  permissions(peer: TrustedPeer): PeerPermissions | undefined {
    try {
      const entry = registered(this.channel, peer.endpoint);
      const pin = this.entries().find((item) => item.endpoint === peer.endpoint);
      if (entry?.enabled && (!entry.hostId || peer.hostId === entry.hostId) && pin?.hostId === peer.hostId
        && pin.fingerprint === peer.fingerprint) return entry.permissions;
    } catch { /* A malformed registry or trust store grants no access. */ }
  }

  incoming(fingerprint: string): TrustedPeer | undefined {
    try {
      const peer = this.entries().find((item) => item.fingerprint === fingerprint);
      if (peer && this.permissions(peer)) return peer;
    } catch { /* Invalid trust grants no access. */ }
  }

  check(endpoint: string): RegisteredHost {
    const entry = registered(this.channel, endpoint);
    if (!entry?.enabled) throw new Error("Register and enable the other host in Hosts first");
    return entry;
  }

  checkCandidate(peer: TrustedPeer): RegisteredHost {
    const entry = this.check(peer.endpoint);
    if (peer.hostId === this.hostId || peer.fingerprint === this.identity.fingerprint) throw new Error("Cannot pair this host with itself");
    if (entry.hostId && entry.hostId !== peer.hostId) throw new Error("The registered service identity changed; clear the old pin explicitly before repairing");
    for (const pin of this.entries()) {
      if (pin.endpoint === peer.endpoint ? pin.hostId !== peer.hostId || pin.fingerprint !== peer.fingerprint
        : pin.hostId === peer.hostId || pin.fingerprint === peer.fingerprint) throw new Error("Peer TLS identity conflicts with an existing pairing; revoke that pairing first");
    }
    return entry;
  }

  save(peer: TrustedPeer): void {
    this.checkCandidate(peer);
    const peers = this.entries();
    if (!peers.some((pin) => pin.endpoint === peer.endpoint)) this.write([...peers, peer]);
  }

  status(endpoint: string): TrustedPeer | undefined { return this.entries().find((peer) => peer.endpoint === endpoint); }

  revoke(endpoint: string): void {
    const peers = this.entries();
    const next = peers.filter((peer) => peer.endpoint !== endpoint);
    if (next.length !== peers.length) this.write(next);
  }

  private write(peers: TrustedPeer[]): void {
    const path = trustFile(this.root), temp = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify({ version: 1, channel: this.channel, localFingerprint: this.identity.fingerprint, hostId: this.hostId, peers }) + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
}
