// Scenario helpers for screenshots.sh.
//   prompts                 print "dir<TAB>prompt" per session
//   titled < status.json    print how many scenario sessions have their title
//   projects APP < status   create the projects, assign the sessions and ask the coordinator
//   conversation            print "index<TAB>title" of the conversation to show
//   accepted < status       print how many sessions accepted a prompt
//   diagnose < status       print each session's state, for timeouts
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [mode, app] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(new URL("./scenario.json", import.meta.url), "utf8"));
const status = () => JSON.parse(readFileSync(0, "utf8"));
const titleOf = (row) => row.name ?? row.title;

function rowsByTitle(state) {
	const rows = new Map(state.state.sessions.map((row) => [titleOf(row), row]));
	return scenario.sessions.map((session) => rows.get(session.title));
}

async function until(description, check) {
	for (let attempt = 0; attempt < 120; attempt++) {
		if (await check()) return;
		await sleep(500);
	}
	throw new Error(`Timed out waiting for ${description}`);
}

// The coordinator asks for a thread on a host that is offline, so the overview shows a waiting start.
async function askCoordinator(client, serviceEpoch) {
	const { project: projectId, prompt } = scenario.coordinator;
	const { sessionId } = await client.request("project.coordinator", { projectId });
	await client.request("attach", { sessionId, label: "screenshots" });
	await until("the coordinator to start", async () => (await client.request("snapshot")).phase === "ready");
	const command = async (operation, payload, controlToken) => client.request("command", { version: 1, id: randomUUID(), sessionId, serviceEpoch,
		runtimeRevision: (await client.request("snapshot")).runtimeRevision, operation, payload, ...(controlToken && { controlToken }) });
	await command("control.acquire", {});
	await command("prompt.submit", { text: prompt }, (await client.request("grant")).token);
	await until("the coordinator's thread start", async () => {
		const { projects, sessions } = await client.request("sessions.subscribe");
		return projects.find((project) => project.id === projectId).starts?.length
			&& ["Done", "Idle"].includes(sessions.find((row) => row.id === sessionId).live?.status);
	});
}

if (mode === "prompts") {
	for (const session of scenario.sessions) console.log(`${session.dir}\t${session.prompt}`);
} else if (mode === "titled") {
	console.log(rowsByTitle(status()).filter(Boolean).length);
} else if (mode === "projects") {
	const state = status(), { serviceEpoch } = state;
	const rows = rowsByTitle(state);
	const { LocalClient } = await import(pathToFileURL(join(app, "server/dist/local-client.js")));
	const { client } = await LocalClient.open(dirname(state.endpoint), state.channel);
	try {
		for (const { id, name } of scenario.projects) await client.request("project.edit", { action: "create", projectId: id, name });
		for (const [index, { project }] of scenario.sessions.entries()) {
			if (project) await client.request("host.organize", { serviceEpoch, action: "project", sessionId: rows[index].id, projectId: project });
		}
		await askCoordinator(client, serviceEpoch);
	} finally {
		client.close();
	}
} else if (mode === "accepted") {
	console.log(status().state.sessions.filter((row) => !row.provisional).length);
} else if (mode === "diagnose") {
	for (const row of status().state.sessions) {
		const state = row.live?.status ?? (row.stopReason ? `stopped (${row.stopReason})` : "not running");
		console.log(`${row.cwd}: ${titleOf(row) ?? "untitled"}, ${state}`);
	}
} else if (mode === "conversation") {
	const index = scenario.sessions.findIndex((session) => session.title === scenario.conversation);
	if (index < 0) throw new Error(`No session titled ${scenario.conversation}`);
	console.log(`${index}\t${scenario.conversation}`);
} else {
	throw new Error(`Unknown mode: ${mode}`);
}
