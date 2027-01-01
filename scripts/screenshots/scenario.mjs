// Scenario helpers for screenshots.sh.
//   prompts                 print "dir<TAB>prompt" per thread
//   titled < status.json    print how many scenario threads have their title
//   offline-host APP PORT   add a host that is never online to the stopped service's network
//   projects APP < status   create the projects, assign the threads and ask the coordinator
//   thread            print "index<TAB>title" of the thread to show
//   accepted < status       print how many threads accepted a prompt
//   diagnose < status       print each thread's state, for timeouts
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [mode, app, port] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(new URL("./scenario.json", import.meta.url), "utf8"));
const status = () => JSON.parse(readFileSync(0, "utf8"));
const titleOf = (row) => row.name ?? row.title;

function rowsByTitle(state) {
	const rows = new Map(state.state.threads.map((row) => [titleOf(row), row]));
	return scenario.threads.map((thread) => rows.get(thread.title));
}

async function until(description, check) {
	for (let attempt = 0; attempt < 120; attempt++) {
		if (await check()) return;
		await sleep(500);
	}
	throw new Error(`Timed out waiting for ${description}`);
}

// The coordinator asks for a thread on a host that is offline, so the overview shows a waiting start.
async function askCoordinator(client, serviceEpoch, projectIds) {
	const { project, prompt } = scenario.coordinator, projectId = projectIds.get(project);
	const { threadId } = await client.request("project.coordinator", { projectId });
	await client.request("attach", { threadId, label: "screenshots" });
	await until("the coordinator to start", async () => (await client.request("snapshot")).phase === "ready");
	const command = async (operation, payload, controlToken) => client.request("command", { version: 1, id: randomUUID(), threadId, serviceEpoch,
		runtimeRevision: (await client.request("snapshot")).runtimeRevision, operation, payload, ...(controlToken && { controlToken }) });
	await command("control.acquire", {});
	await command("prompt.submit", { text: prompt }, (await client.request("grant")).token);
	await until("the coordinator's thread start", async () => {
		const { projects, threads } = await client.request("threads.subscribe");
		return projects.find((project) => project.id === projectId).starts?.length
			&& ["Done", "Idle"].includes(threads.find((row) => row.id === threadId).live?.status);
	});
	return threadId;
}

if (mode === "prompts") {
	for (const thread of scenario.threads) console.log(`${thread.dir}\t${thread.prompt}`);
} else if (mode === "titled") {
	console.log(rowsByTitle(status()).filter(Boolean).length);
} else if (mode === "offline-host") {
	const load = (name) => import(pathToFileURL(join(app, "server/dist", name)));
	const { requireNetwork, revisionOf, saveNetwork } = await load("network.js");
	const root = (await load("service-paths.js")).defaultRoot(), network = requireNetwork(root), { registry } = network;
	// Nothing listens on the laptop's port.
	saveNetwork(root, revisionOf(registry), { ...network, registry: { ...registry, generation: registry.generation + 1, members: [
		{ ...registry.members[0], alias: "desktop", remote: `https://127.0.0.1:${port}` },
		{ hostId: randomUUID(), fingerprint: "0".repeat(64), alias: "laptop", remote: "https://127.0.0.1:9" }] } });
} else if (mode === "projects") {
	const state = status(), { serviceEpoch } = state;
	const rows = rowsByTitle(state);
	const { LocalClient } = await import(pathToFileURL(join(app, "server/dist/local-client.js")));
	const { client } = await LocalClient.open(dirname(state.endpoint));
	try {
		// The service chooses the IDs; those in the scenario only connect its entries.
		const projectIds = new Map();
		for (const { id, name } of scenario.projects) projectIds.set(id, (await client.request("project.edit", { action: "create", name })).projectId);
		for (const [index, { project }] of scenario.threads.entries()) {
			if (project) await client.request("host.organize", { serviceEpoch, action: "project", threadId: rows[index].id, projectId: projectIds.get(project) });
		}
		console.log(await askCoordinator(client, serviceEpoch, projectIds));
	} finally {
		client.close();
	}
} else if (mode === "accepted") {
	console.log(status().state.threads.filter((row) => !row.provisional).length);
} else if (mode === "diagnose") {
	for (const row of status().state.threads) {
		const state = row.live?.status ?? (row.stopReason ? `stopped (${row.stopReason})` : "not running");
		console.log(`${row.cwd}: ${titleOf(row) ?? "untitled"}, ${state}`);
	}
} else if (mode === "thread") {
	const index = scenario.threads.findIndex((thread) => thread.title === scenario.conversation);
	if (index < 0) throw new Error(`No thread titled ${scenario.conversation}`);
	console.log(`${index}\t${scenario.conversation}`);
} else {
	throw new Error(`Unknown mode: ${mode}`);
}
