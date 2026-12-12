import { execFile } from "node:child_process";

// Rex.app does not put its CLI on PATH.
const BINARIES = ["rex", "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"];

function query(binary: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(binary, ["--autostart=false", "--timeout=2s", "server", "status", "--json"], { timeout: 3000 }, (error, stdout) => {
      if (error) { resolve(undefined); return; }
      try {
        const id: unknown = JSON.parse(stdout)?.host_id;
        resolve(typeof id === "string" && id !== "" ? id : undefined);
      } catch { resolve(undefined); }
    });
  });
}

/** Identifies the Rex server that runs as this account on this machine, so a
 * frontend can match a Rex window on that server to this service. Without a
 * running Rex server there is no identity, and the next caller checks again. */
export class RexHost {
  private id?: string;
  private probe?: Promise<void>;
  async current(): Promise<string | undefined> {
    if (this.id) return this.id;
    this.probe ??= (async () => {
      for (const binary of BINARIES) {
        this.id = await query(binary);
        if (this.id) break;
      }
    })().finally(() => { this.probe = undefined; });
    await this.probe;
    return this.id;
  }
}
