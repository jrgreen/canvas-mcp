import { CanvasError } from "../canvas.js";

const isScore = (x) => typeof x === "number" && Number.isFinite(x);
const positiveId = (x) => Number.isSafeInteger(x) && x > 0;
const allowed = (value) => value === true || value === "true";
const maxRows = 500;
const minCohort = 10;

function assertId(id) {
	if (!positiveId(id)) throw new Error("Invalid Canvas ID");
}

// Never expose upstream response bodies (they can contain student data).
export async function instructorResult(fn) {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof CanvasError) throw new Error(`Canvas instructor request failed (HTTP ${error.status})`);
		throw error;
	}
}

export function gradeSummary(scores) {
	const n = scores.length;
	if (n < minCohort) return { suppressed: true, minimum_cohort: minCohort };
	const sorted = [...scores].sort((a, b) => a - b);
	const mean = sorted.reduce((sum, x) => sum + x, 0) / n;
	const q = (p) => {
		const i = (n - 1) * p;
		return sorted[Math.floor(i)] + (i % 1) * (sorted[Math.ceil(i)] - sorted[Math.floor(i)]);
	};
	// Round to whole units, omit extrema and raw score lists.
	return { count: n, mean: Math.round(mean), median: Math.round(q(0.5)),
		q1: Math.round(q(0.25)), q3: Math.round(q(0.75)),
		population_sd: Math.round(Math.sqrt(sorted.reduce((s, x) => s + (x - mean) ** 2, 0) / n)) };
}

function totals(e) {
	return {
		current_score: e.grades?.current_score ?? null,
		current_grade: e.grades?.current_grade ?? null,
		final_score: e.grades?.final_score ?? null,
		final_grade: e.grades?.final_grade ?? null,
		override_score: e.override_score ?? null,
		override_grade: e.override_grade ?? null,
		unposted_current_score: e.grades?.unposted_current_score ?? e.unposted_current_score ?? null,
		unposted_final_score: e.grades?.unposted_final_score ?? e.unposted_final_score ?? null,
	};
}

function assignmentInfo(a) {
	return { assignment_id: a.id, name: a.name, points_possible: a.points_possible,
		omit_from_final_grade: a.omit_from_final_grade === true };
}

function protectedAssignment(a) {
	// Don't query per-student scores on anonymous or moderated assignments,
	// even if Canvas would otherwise grant permission.
	return a.anonymous_grading === true || a.moderated_grading === true || a.published !== true;
}

function submissionInfo(s, a) {
	return { ...assignmentInfo(a), score: s.score ?? null, grade: s.grade ?? null,
		excused: s.excused ?? null, missing: s.missing ?? null, late: s.late ?? null,
		state: s.workflow_state ?? null, submitted_at: s.submitted_at ?? null,
		posted_at: s.posted_at ?? null,
		grade_matches_current_submission: s.grade_matches_current_submission ?? null };
}

function isUngraded(s) {
	return (s.submitted_at != null || ["submitted", "pending_review"].includes(s.workflow_state)) &&
		(s.score == null || s.grade_matches_current_submission === false || s.workflow_state === "pending_review");
}

export function createInstructorData(canvas, policy) {
	const complete = (path, params) => canvas.getList(path, params, { requireComplete: true });
	async function authorize(courseId, identifiable = false, roster = false) {
		assertId(courseId);
		if (!["aggregate", "identifiable"].includes(policy?.mode) ||
			!policy.courseIds?.includes(courseId) || (identifiable && policy.mode !== "identifiable")) {
			throw new Error("Instructor access is not enabled for this course or data mode");
		}
		const perms = await canvas.getOne(`/courses/${courseId}/permissions`, {
			"permissions[]": ["view_all_grades", "read_roster"],
		});
		if (!allowed(perms?.view_all_grades) || (roster && !allowed(perms?.read_roster))) {
			throw new Error("Canvas did not grant the required instructor permissions");
		}
	}
	async function enrollments(c) {
		const raw = await complete(`/courses/${c}/enrollments`, {
			"type[]": ["StudentEnrollment"], "state[]": ["active"],
		});
		const map = new Map();
		for (const e of raw) {
			if (e.type !== "StudentEnrollment" || e.enrollment_state !== "active" || !positiveId(e.user_id)) continue;
			const prior = map.get(e.user_id);
			if (prior) {
				// Avoid silently selecting among conflicting course totals.
				if (JSON.stringify(totals(e)) !== JSON.stringify(totals(prior))) {
					throw new Error("Conflicting student enrollment totals; inspect Canvas directly");
				}
				continue;
			}
			map.set(e.user_id, e);
		}
		return map;
	}
	const identity = (e) => ({ student_id: e.user_id, name: e.user?.name ?? null });
	async function assignment(c, a) {
		assertId(a);
		const row = await canvas.getOne(`/courses/${c}/assignments/${a}`);
		if (protectedAssignment(row)) throw new Error("Unpublished, anonymous, or moderated assignment excluded");
		return row;
	}
	async function assignmentList(c) {
		return (await complete(`/courses/${c}/assignments`, {})).filter(a => !protectedAssignment(a));
	}
	async function submissions(c, a, students) {
		const raw = await complete(`/courses/${c}/assignments/${a.id}/submissions`, { "include[]": ["visibility"] });
		const rows = raw.filter(s => students.has(s.user_id) && s.assignment_id === a.id && s.assignment_visible !== false);
		if (new Set(rows.map(s => s.user_id)).size !== rows.length) throw new Error("Duplicate submission rows; inspect Canvas directly");
		return rows;
	}
	function bounded(rows) {
		if (rows.length > maxRows) throw new Error("More than 500 matching rows; request one assignment or student at a time");
		return rows;
	}
	return {
		async roster(c) {
			await authorize(c, true, true);
			return { course_id: c, students: [...(await enrollments(c)).values()].map(identity) };
		},
		async gradebook(c) {
			await authorize(c, true, true);
			return { course_id: c, students: [...(await enrollments(c)).values()].map(e => ({ ...identity(e), ...totals(e) })),
				note: "Canvas enrollment totals; current/final, override and unposted values are separate." };
		},
		async scores(c, a) {
			await authorize(c, true, true);
			const students = await enrollments(c);
			const item = await assignment(c, a);
			const rows = await submissions(c, item, students);
			return { course_id: c, ...assignmentInfo(item), submissions: rows.map(s => ({ ...identity(students.get(s.user_id)), ...submissionInfo(s, item) })) };
		},
		async student(c, id) {
			assertId(id);
			await authorize(c, true, true);
			const students = await enrollments(c);
			if (!students.has(id)) throw new Error("Student is not in the visible active roster");
			const items = await assignmentList(c);
			const result = [];
			// Request only the specified student and explicitly approved assignment IDs.
			for (let i = 0; i < items.length; i += 25) {
				const chunk = items.slice(i, i + 25);
				const lookup = new Map(chunk.map(a => [a.id, a]));
				const raw = await complete(`/courses/${c}/students/submissions`, {
					"student_ids[]": [id], "assignment_ids[]": chunk.map(a => a.id), "include[]": ["visibility"],
				});
				for (const s of raw) if (s.user_id === id && lookup.has(s.assignment_id) && s.assignment_visible !== false)
					result.push(submissionInfo(s, lookup.get(s.assignment_id)));
			}
			return { course_id: c, ...identity(students.get(id)), ...totals(students.get(id)), submissions: bounded(result) };
		},
		async work(c, a, kind) {
			await authorize(c, true, true);
			const students = await enrollments(c);
			const items = a === undefined ? await assignmentList(c) : [await assignment(c, a)];
			if (items.length > 100) throw new Error("Too many assignments; specify assignment_id");
			const rows = [];
			for (const item of items) {
				for (const s of await submissions(c, item, students)) {
					if (s.excused === true) continue;
					if (kind === "missing" ? s.missing === true : isUngraded(s)) {
						rows.push({ ...identity(students.get(s.user_id)), ...submissionInfo(s, item) });
						bounded(rows);
					}
				}
			}
			return { course_id: c, kind, submissions: rows,
				note: "Only Canvas-flagged missing or submitted/ungraded/resubmitted work; no inferred missing students." };
		},
		async statistics(c, a) {
			await authorize(c);
			const students = await enrollments(c);
			let scores, units;
			if (a === undefined) {
				scores = [...students.values()].map(e => e.grades?.current_score).filter(isScore);
				units = "percent (Canvas current score)";
			} else {
				const item = await assignment(c, a);
				const rows = await submissions(c, item, students);
				// Include only posted scores from non-excused current attempts.
				scores = rows.filter(s => s.excused === false && s.posted_at && s.grade_matches_current_submission === true)
					.map(s => s.score).filter(isScore);
				units = "assignment points (posted current attempts)";
			}
			return { course_id: c, assignment_id: a ?? null, units, ...gradeSummary(scores) };
		},
	};
}
