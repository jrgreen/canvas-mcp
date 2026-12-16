# Instructor extension — review draft

## Enable only after approval

This extension adds no dependencies and leaves the original 26 tools and Railway
Dockerfile/health check unchanged. It adds tools conditionally, so a default deploy
still advertises exactly 26 tools. No real Canvas records were used in development.

| Mode | New tools | Effect |
|---|---:|---|
| off (default) | 0 | Existing behavior |
| aggregate | 1 | Rounded cohort statistics only |
| identifiable | 7 | All instructor tools, including student names and scores |

Both enabled modes require explicit `INSTRUCTOR_COURSE_IDS` (comma-separated Canvas
numeric IDs) and HTTPS Canvas. Example for an approved course:

    INSTRUCTOR_MODE=aggregate
    INSTRUCTOR_COURSE_IDS=42

Replace 42 with an approved course ID. Do not enable until institutional approval
covers the server, its hosting provider, the AI client, and the proposed data flow.
Aggregate mode still retrieves identifiable enrollments and submissions at the
server; the reduction only occurs before the response to the AI client.

## Tools and semantics

All arguments are positive numeric Canvas IDs. All requests to Canvas are GET.

| Tool | Parameters | Data |
|---|---|---|
| get_class_statistics | course_id, optional assignment_id | Rounded mean, median, Q1, Q3, population SD; suppressed below 10 graded observations |
| list_students | course_id | Active student names and Canvas user IDs |
| get_class_grades | course_id | Canvas enrollment grade totals, posted/current/final, override and available unposted values |
| get_assignment_grades | course_id, assignment_id | Assignment scores, points, and submission state |
| get_student_grades | course_id, student_id | Enrollment totals plus eligible assignment scores |
| get_missing_submissions | course_id, optional assignment_id | Canvas missing flag; excludes excused |
| get_ungraded_submissions | course_id, optional assignment_id | Submitted or pending review work without a score, or a resubmission needing grading; excludes excused |

Gradebook totals are taken from Canvas, not reconstructed by assuming a grading
formula. Current vs final totals and overrides remain separate. Null means Canvas
did not return the field, not zero. Assignment-level scores can include unposted
scores in identifiable mode; check posted_at. Aggregate assignment summaries use
only posted, non-excused scores on the current attempt. Course-level statistics use
Canvas's current_score, a percentage, rather than recalculating weighted grades.
Quartiles are linearly interpolated; SD is population SD, not sample SD.
Scores are rounded to integer units in aggregate responses, without extrema,
raw scores, names, student IDs, sections, or arbitrary subgroup filters. The
minimum of ten is a design safeguard, not a legal de-identification guarantee.
Repeated queries or outside knowledge can still enable inference.

Only active StudentEnrollment rows are included; concluded/inactive enrollments
and student-view test accounts are excluded. Multi-section enrollments are
deduplicated by Canvas user ID; conflicting totals fail rather than choosing
one. Endpoint results are constrained to returned visible active roster IDs.
Anonymous, moderated and unpublished assignments are excluded from assignment
score and submission queries entirely. Missing statuses are not inferred from
deadlines or absent submissions, since exemptions, differentiated assignments
and due date overrides can make such inference incorrect. Unsubmitted work
with no grade is not the same as submitted but ungraded work.

Existing list calls retain their 5-page cap. New instructor calls demand full
pagination within that cap; otherwise they error. Course-wide missing/ungraded
queries cap assignment count at 100, matching rows at 500, and can be narrowed
to a particular assignment. No course-wide student-by-assignment matrix is
returned in one call; request assignment scores or individual grades as needed.
Canvas permissions and section restrictions can limit visible data. This is not
an official grade export or substitute for the authoritative Canvas gradebook.

## Security and privacy review

* Instructor permissions are checked server-side for every new tool invocation.
  Identifiable tools require view_all_grades and read_roster; aggregate requires
  view_all_grades. Unknown or false permission values are denied.
* Never place actual records, credentials, connector URLs, or logs in this
  public GitHub fork. Names and Canvas IDs are protected records; email, SIS ID,
  free-text submission content, attachments and comments are not returned.
* Application-level Canvas errors for instructor tools are sanitized; successful
  outputs aren't logged by the new code. The MCP route sets Cache-Control:
  no-store. Railway and AI-client logging/retention are outside this code's
  control. Inspect their settings and agreements before activation.
* The existing path secret is effectively a shared password; it can appear in
  HTTP access logs, URLs, client configuration or browser history. Anyone with
  it can invoke enabled tools. Rotate the secret and previously exposed token,
  keep the app private, and use an expiring, minimum-scope credential if
  available. The Canvas token itself can have broader privileges than this
  server's GET-only code. Prefer institutional identity/authentication and
  managed hosting before enabling identifiable mode.
* This patch does not secure the legacy tools against every possible disclosure:
  the existing inbox/discussion/content tools may already contain sensitive
  information, and the new allowlist applies only to instructor extensions.
  For an institution-approved aggregate-only service, use a separate restricted
  deployment that exposes only approved tools; that redesign is outside this patch.
* FERPA: consult the UMass Boston Registrar and IT/security office. Instructor
  access for a legitimate educational interest does not automatically authorize
  disclosure to a third-party cloud or AI provider. UMass Boston's published
  rules call for appropriate institutional control of outside contractors.
  Do not assume these services meet that standard.

References:
- https://www.umb.edu/registrar/faculty-staff/ferpa-guidelines/
- https://www.umb.edu/registrar/policies/ferpa/
- https://developerdocs.instructure.com/services/canvas/resources/enrollments
- https://developerdocs.instructure.com/services/canvas/resources/submissions
- https://developerdocs.instructure.com/services/canvas/permissions/details/file.permissions_view_all_grades

## Review, deployment, and rollback

1. Review the patch against the fork's current main. Use a fresh local clone
   and `git apply --check canvas-instructor.patch` then `git apply canvas-instructor.patch`.
2. Run `npm ci` and `npm run check` with no real Canvas credentials.
   The mocked tests exercise denial paths, redaction, score semantics, GET-only
   requests, pagination and opt-in config. Review SDK registration via tools/list.
3. Only after explicit approval, put changes on a review branch. Do not push
   to Railway's watched branch without separate deployment approval.
4. Following institutional approval, set instructor variables on the approved
   deployment, start with aggregate mode, and confirm tool discovery after
   refreshing the MCP plugin. Validate against the Canvas UI only with explicit
   authorization before retrieving any real records.
5. To disable new tools, set INSTRUCTOR_MODE=off and redeploy. Remove the
   connector from the AI client if needed and rotate credentials if exposed.
   If rollback is required, redeploy the previously working commit.

This is a draft that needs a review and live compatibility validation. It is
not a certification of FERPA compliance.
