// Scenario helpers for screenshots.sh.
//   prompts                 print "dir<TAB>prompt" per session
//   titled < status.json    print how many scenario sessions have their title
//   groups APP < status     assign the scenario groups on the running service
//   conversation            print "index<TAB>title" of the conversation to show
//   accepted < status       print how many sessions accepted a prompt
//   diagnose < status       print each session's state, for timeouts
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, app] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(new URL("./scenario.json", import.meta.url), "utf8"));
const status = () => JSON.parse(readFileSync(0, "utf8"));
const titleOf = (row) => row.name ?? row.title;

function rowsByTitle(state) {
	const rows = new Map(state.state.sessions.map((row) => [titleOf(row), row]));
	return scenario.sessions.map((session) => rows.get(session.title));
}

if (mode === "prompts") {
	for (const session of scenario.sessions) console.log(`${session.dir}\t${session.prompt}`);
} else if (mode === "titled") {
	console.log(rowsByTitle(status()).filter(Boolean).length);
} else if (mode === "groups") {
	const state = status();
	const rows = rowsByTitle(state);
	const { LocalClient } = await import(pathToFileURL(join(app, "server/dist/local-client.js")));
	const { client } = await LocalClient.open(dirname(state.endpoint), state.channel);
	try {
		for (const [index, { group }] of scenario.sessions.entries()) {
			if (group) await client.request("host.organize", { serviceEpoch: state.serviceEpoch, action: "assign", sessionId: rows[index].id, group });
		}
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
