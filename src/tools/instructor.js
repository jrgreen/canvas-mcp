import { z } from "zod";
import { readOnly, run } from "./shared.js";
import { createInstructorData, instructorResult } from "./instructor-data.js";

export function registerInstructorTools(server, canvas, policy) {
	const data = createInstructorData(canvas, policy);
	const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
	const course = { course_id: id };
	const assignment = { ...course, assignment_id: id };
	const optionalAssignment = { ...course, assignment_id: id.optional() };
	const register = (name, description, inputSchema, fn) =>
		server.registerTool(name, { description, inputSchema, annotations: readOnly },
			(args) => run(() => instructorResult(() => fn(args))));
	register("get_class_statistics", "Instructor: aggregate current class scores or posted assignment scores; suppress small cohorts; no student identifiers.", optionalAssignment,
		({ course_id, assignment_id }) => data.statistics(course_id, assignment_id));
	if (policy.mode !== "identifiable") return;
	register("list_students", "Instructor: active student roster with Canvas IDs and names; contains protected student records.", course,
		({ course_id }) => data.roster(course_id));
	register("get_class_grades", "Instructor: active students' Canvas enrollment totals, not estimated totals; includes protected student records.", course,
		({ course_id }) => data.gradebook(course_id));
	register("get_assignment_grades", "Instructor: individual scores and status for one published non-anonymous non-moderated assignment.", assignment,
		({ course_id, assignment_id }) => data.scores(course_id, assignment_id));
	register("get_student_grades", "Instructor: one active student's Canvas totals and eligible assignment scores. Requires a Canvas student ID.", { ...course, student_id: id },
		({ course_id, student_id }) => data.student(course_id, student_id));
	register("get_missing_submissions", "Instructor: Canvas-flagged missing submissions, excluding excused work; optionally restrict to one assignment.", optionalAssignment,
		({ course_id, assignment_id }) => data.work(course_id, assignment_id, "missing"));
	register("get_ungraded_submissions", "Instructor: submitted or resubmitted work needing grading; optionally restrict to one assignment.", optionalAssignment,
		({ course_id, assignment_id }) => data.work(course_id, assignment_id, "ungraded"));
}
