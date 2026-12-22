import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { privateJson } from "./catalog-storage.js";
import { object } from "./pi-records.js";

export const keyPath = (root: string) => join(root, "update-key.json");
export async function updateKey(root: string): Promise<Buffer> {
  const key = await privateJson(keyPath(root), 128);
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid update key");
  return Buffer.from(key, "hex");
}

// Only the private local socket uses plaintext. Bind each remote exchange to the
// server's fresh connection ID, the host/epoch and the client's unique request ID.
export function updateChannel(key: Buffer | undefined, channel: string, host: string, epoch: string, connection: string, id: string) {
  const context = (direction: string) => Buffer.from(JSON.stringify(["pi-console.update.v1", channel, host, epoch, connection, id, direction]));
  return {
    encode(direction: "request" | "reply", value: Record<string, unknown>) {
      if (!key) return value;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(context(direction));
      const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return { sealed: Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64") };
    },
    decode(direction: "request" | "reply", value: unknown): Record<string, unknown> {
      if (!object(value)) throw new Error("Invalid update message");
      if (!key) return value;
      try {
        if (typeof value.sealed !== "string" || value.sealed.length > 32768 || Object.keys(value).length !== 1) throw new Error();
        const data = Buffer.from(value.sealed, "base64");
        const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
        cipher.setAAD(context(direction));
        cipher.setAuthTag(data.subarray(12, 28));
        const plain = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
        const decoded: unknown = JSON.parse(plain.toString());
        if (object(decoded)) return decoded;
      } catch { /* Never treat an unverified message as an update. */ }
      throw new Error("Update authentication failed. Check that both machines use the same update key.");
    },
  };
}
