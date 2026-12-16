import assert from "node:assert/strict";
import { test } from "node:test";
import { createInstructorData, gradeSummary, instructorResult } from "../src/tools/instructor-data.js";
import { CanvasError, createCanvasClient } from "../src/canvas.js";
import { loadConfig } from "../src/config.js";

const mode = (v = "identifiable") => ({ mode: v, courseIds: [42] });
const enrollment = (id, score) => ({ type: "StudentEnrollment", enrollment_state: "active", user_id: id,
	user: { name: "Synthetic " + id, email: "never-return@example.invalid", sis_user_id: "PRIVATE" },
	grades: { current_score: score, final_score: score - 1 } });
const fixture = (opts = {}) => {
	const calls = [];
	const students = Array.from({ length: 12 }, (_, i) => enrollment(i + 1, 70 + i));
	students.push(students[0], { ...students[0], type: "StudentViewEnrollment" });
	const a = { id: 99, name: "Synthetic exam", published: true, points_possible: 100 };
	const submissions = students.slice(0, 12).map((e, i) => ({ user_id: e.user_id, assignment_id: 99,
		score: i === 0 ? 0 : 70 + i, excused: false, workflow_state: "graded",
		grade_matches_current_submission: true, posted_at: "2026-01-01", body: "PRIVATE" }));
	submissions.push({ user_id: 999, assignment_id: 99, score: 100 });
	submissions[1] = { ...submissions[1], missing: true, score: null, posted_at: null, workflow_state: "unsubmitted" };
	submissions[2] = { ...submissions[2], score: null, workflow_state: "submitted", submitted_at: "2026-01-01" };
	submissions[3] = { ...submissions[3], missing: true, excused: true };
	submissions[4] = { ...submissions[4], grade_matches_current_submission: false, submitted_at: "2026-01-01" };
	const fetchImpl = async (url, init) => {
		const u = new URL(url); calls.push([u, init.method ?? "GET"]);
		const p = u.pathname;
		if (p.endsWith("/permissions")) return Response.json(opts.permissions ?? { view_all_grades: true, read_roster: true });
		if (p.endsWith("/enrollments")) return Response.json(students);
		if (p.endsWith("/assignments/99")) return Response.json({ ...a, ...opts.assignment });
		if (p.endsWith("/assignments")) return Response.json([a, { ...a, id: 100, anonymous_grading: true }]);
		if (p.endsWith("/students/submissions")) return Response.json(submissions.filter(s => s.user_id === Number(u.searchParams.get("student_ids[]"))));
		if (p.endsWith("/submissions")) return Response.json(submissions);
		throw new Error("Unexpected request");
	};
	const canvas = createCanvasClient({ baseUrl: "https://canvas.example.invalid", token: "fake", fetchImpl });
	return { calls, data: createInstructorData(canvas, opts.policy ?? mode()) };
};

test("disabled, unapproved courses and aggregate identity requests fail before any network calls", async () => {
	for (const [policy, course] of [[mode("off"), 42], [mode(), 43], [mode("aggregate"), 42]]) {
		const { data, calls } = fixture({ policy });
		await assert.rejects(data.gradebook(course), /not enabled/);
		assert.equal(calls.length, 0);
	}
});
test("permission denied before roster retrieval", async () => {
	const { data, calls } = fixture({ permissions: { view_all_grades: "false", read_roster: true } });
	await assert.rejects(data.roster(42), /permissions/);
	assert.equal(calls.length, 1);
});
test("roster deduplicates, strips email/SIS ID, excludes test student", async () => {
	const { data, calls } = fixture();
	const result = await data.roster(42);
	assert.equal(result.students.length, 12);
	assert.deepEqual(result.students[0], { student_id: 1, name: "Synthetic 1" });
	assert.ok(calls.every(([, method]) => method === "GET"));
});
test("gradebook retains Canvas totals", async () => {
	const { data } = fixture();
	assert.equal((await data.gradebook(42)).students[0].current_score, 70);
});
test("assignment grades preserve zero, exclude non-roster, strip submission body", async () => {
	const { data } = fixture();
	const result = await data.scores(42, 99);
	assert.equal(result.submissions.length, 12);
	assert.equal(result.submissions[0].score, 0);
	assert.ok(!JSON.stringify(result).includes("PRIVATE"));
});
test("anonymous/moderated/unpublished assignment refused before submissions", async () => {
	for (const assignment of [{ anonymous_grading: true }, { moderated_grading: true }, { published: false }]) {
		const { data, calls } = fixture({ assignment });
		await assert.rejects(data.scores(42, 99), /excluded/);
		assert.ok(!calls.some(([url]) => url.pathname.endsWith("/submissions")));
	}
});
test("individual request excludes protected assignments and other students", async () => {
	const { data, calls } = fixture();
	const result = await data.student(42, 1);
	assert.equal(result.submissions.length, 1);
	const u = calls.find(([url]) => url.pathname.endsWith("/students/submissions"))[0];
	assert.deepEqual(u.searchParams.getAll("assignment_ids[]"), ["99"]);
	assert.deepEqual(u.searchParams.getAll("student_ids[]"), ["1"]);
	await assert.rejects(data.student(42, 999), /not in/);
});
test("missing is Canvas-flagged; ungraded catches new attempts, excludes excused", async () => {
	const { data } = fixture();
	assert.deepEqual((await data.work(42, 99, "missing")).submissions.map(s => s.student_id), [2]);
	assert.deepEqual((await data.work(42, 99, "ungraded")).submissions.map(s => s.student_id), [3, 5]);
});
test("aggregate outputs no identity and suppresses small cohorts", async () => {
	const { data } = fixture({ policy: mode("aggregate") });
	const result = await data.statistics(42);
	assert.equal(result.count, 12);
	assert.equal(result.mean, 76);
	assert.ok(!JSON.stringify(result).includes("Synthetic"));
	assert.equal((await data.statistics(42, 99)).suppressed, true);
	assert.deepEqual(gradeSummary([0, 100]), { suppressed: true, minimum_cohort: 10 });
});
test("strict pagination fails rather than reporting partial results", async () => {
	let calls = 0;
	const canvas = createCanvasClient({ baseUrl: "https://canvas.example.invalid", token: "fake",
		fetchImpl: async () => { calls++; return Response.json([], { headers: { Link: '<https://canvas.example.invalid/api/v1/x?page=2>; rel="next"' } }); } });
	await assert.rejects(canvas.getList("/x", {}, { requireComplete: true }), /pagination limit/);
	assert.equal(calls, 5);
});
test("upstream response bodies are sanitized", async () => {
	await assert.rejects(instructorResult(() => { throw new CanvasError(403, "Forbidden", "PRIVATE"); }),
		e => e.message.includes("403") && !e.message.includes("PRIVATE"));
});
test("configuration defaults off and requires explicit course IDs", () => {
	const env = { CANVAS_BASE_URL: "https://canvas.example.invalid", CANVAS_API_TOKEN: "fake", MCP_SECRET: "a".repeat(64) };
	assert.equal(loadConfig(env).instructor.mode, "off");
	assert.throws(() => loadConfig({ ...env, INSTRUCTOR_MODE: "aggregate" }), /COURSE_IDS/);
	assert.deepEqual(loadConfig({ ...env, INSTRUCTOR_MODE: "aggregate", INSTRUCTOR_COURSE_IDS: "42, 43" }).instructor.courseIds, [42, 43]);
});
