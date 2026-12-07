import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { sessionResumeOf } from "../src/core/storage/session/session-resume.ts";
import { cleanups, normalized, session } from "./sql-session-store-resume-sessions.js";

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

test("a row whose summary state names no seq for the column is read without the column's index (#7111)", async () => {
	const fixture = await session();
	const { database, header, entries, kinds, append, row, reader } = fixture;
	for (let n = 0; n < 20; n++) await append([kinds.user(n), kinds.child(n, "running")]);
	for (let n = 0; n < 5; n++) await append([kinds.child(n, "terminal")]);
	// As an older build leaves the row once it appended: its own summary state, without the seq, and the column as it
	// was, which a write of a build without the column never changes. Here the column claims to be current, as an
	// index it doesn't fold the latest entries into would.
	assert.notEqual((await row()).state.resumeAt, entries.length);
	await database.run(
		"UPDATE session_sessions SET summary_state = json_remove(summary_state, '$.resumeAt', '$.resumeBytes'), resume_index = json_set(resume_index, '$.seq', last_seq) WHERE id = ?",
		header.id,
	);
	assert.equal(normalized(await (await reader()).readResume(header.id)), normalized(sessionResumeOf(header, entries)));
}, 60_000);

test("a column whose index is not the one the summary state names is read as no index (#7111)", async () => {
	const fixture = await session();
	const { database, header, entries, kinds, append, row, reader } = fixture;
	await append([kinds.child(1, "running")]);
	const at = (await row()).state.resumeAt as number;
	assert.equal(at, entries.length - 1, "the stored index is one append behind");
	// The column claims to fold the entry after the seq the state names, which it doesn't.
	await database.run(
		"UPDATE session_sessions SET resume_index = json_set(resume_index, '$.seq', ?) WHERE id = ?",
		at + 1,
		header.id,
	);
	assert.equal(normalized(await (await reader()).readResume(header.id)), normalized(sessionResumeOf(header, entries)));
}, 60_000);
