import type { HostOwner, HostOwnerOptions } from "./host-owner.js";
import type { ServiceRestart } from "./service-restart.js";
import { prepareInstall } from "./update-install.js";
import { updateChannel, updateKey } from "./update-channel.js";

/** A single connection owns its plan. No caller-supplied refs, paths, code or force flags. */
export function updateSession(options: HostOwnerOptions & { root: string }, owner: HostOwner, restarts: ServiceRestart,
  connection: string, remote: boolean, buildId: string) {
  let next = "check";
  let plan: Awaited<ReturnType<typeof prepareInstall>>;
  let selected: string;
  return async (id: string, payload: Record<string, unknown>) => {
    const key = remote ? await updateKey(options.root).catch(() => {
      throw new Error("Remote updates are disabled. Run update pair on that machine.");
    }) : undefined;
    const { hostId, serviceEpoch } = owner;
    const wire = updateChannel(key, options.channel, hostId, serviceEpoch, connection, id);
    const request = wire.decode("request", payload);
    const reply = (data: Record<string, unknown>) => wire.encode("reply", data);
    if (Object.keys(request).length !== 1) throw new Error("Expected an update phase only");
    const phase = request.phase;
    if (phase === "status") return reply({ buildId, restart: await restarts.latest() });
    if (phase !== next || !next) throw new Error("Invalid update sequence. Start a new check.");
    // Consume before awaiting work: a duplicate or lost request must never replay a mutation.
    next = "";
    owner.checkShutdown();
    if ((await restarts.latest())?.status === "accepted") throw new Error("A server restart is pending");
    if (phase === "check") {
      plan = await prepareInstall(options.appRoot, options.channel);
      next = "install";
      return reply(plan.summary);
    }
    if (phase === "install") {
      selected = await plan.install();
      next = "ready";
      return reply({ selected });
    }
    await plan.checkReady(selected);
    owner.checkShutdown();
    if (phase === "ready") {
      next = "restart";
      return reply({ selected });
    }
    return reply(await restarts.request({ hostId, serviceEpoch, id, confirmed: true, force: false }));
  };
}
