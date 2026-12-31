# Backend implementation checklist

This checklist is based on the current frontend screens, domain types, mock API, and the backend starter.

## Current state

- [x] Establish the Phase 0 foundation in `pr_attendence_sys_backend/server.js`: root status and versioned liveness/readiness checks, with MongoDB connectivity required for readiness.
- [x] Add backend routes, persistence, authentication, authorization, validation, and automated tests for Phases 0–2.
- [x] Replace frontend mock-backed calls with backend APIs for implemented authentication, organization, schedule, attendance, reporting, privacy, notification, and audit workflows. Device and enrollment operations remain intentionally gated on firmware details.
- [x] Keep the frontend domain types and `pr_attendence_sys_backend/API_CONTRACT.md` aligned for implemented flows; continue updating the contract as remaining workflows are clarified.

## Phase 0 — Agree on backend contracts and setup

- [ ] Confirm remaining deployment assumptions: email provider, file storage, production hosting/backup approach, and device network/protocol. Confirmed so far: multiple organizations per deployment, MongoDB Atlas, and bearer access/refresh-token API authentication.
- [x] Draft API conventions: `/api/v1`, JSON request/response envelope, pagination, filtering, date/time format, validation errors, authentication errors, and not-found/conflict responses. Finalize after the open architecture decisions are answered.
- [x] Create a draft API specification covering the endpoints in this checklist; keep frontend and backend request/response types aligned.
- [ ] Add backend environment configuration and validation for port, MongoDB URI, allowed frontend origins, token secrets/expiry, email, upload storage, and device authentication.
- [x] Add backend environment configuration and validation for the currently used port, MongoDB URI, allowed frontend origins, and environment. Token, email, upload, and device settings are deferred to the phases that implement them.
- [x] Add liveness/readiness endpoints; readiness reports whether MongoDB is connected, and production startup requires MongoDB configuration.
- [x] Add structured request/error logging, request IDs, graceful shutdown, and centralized error handling.
- [x] Set up a backend test runner and in-memory MongoDB integration-test strategy.
- [ ] Add backend lint/format scripts and CI checks.
- [x] Configure allow-listed CORS, a JSON request body limit, and security headers. Add targeted rate limits alongside the authentication and device-ingestion routes.

## Phase 1 — Authentication, users, roles, and access control

- [x] Create user persistence for name, email, password hash, per-organization role/group membership, active/disabled membership state, and timestamps. Never store or return plaintext passwords.
- [x] Implement `POST /api/v1/auth/login`; return the frontend's user shape plus access/refresh credentials using bearer access tokens.
- [x] Implement refresh rotation, logout/revocation, and `GET /api/v1/auth/me`; define token expiration and invalidation.
- [x] Protect private user/auth routes with bearer authentication middleware and tenant-bound sessions.
- [x] Enforce role permissions on the server for user administration, including tenant scope and guarded role assignment. Group-scoped business queries will be enforced as those APIs are implemented.
- [x] Implement tenant-scoped user administration: list/read/create/update role/group/membership status with privilege-escalation checks.
- [x] Implement forgot-password and reset-password flows with hashed one-time tokens, expiry, non-enumerating responses, and configurable SMTP delivery. SMTP delivery must be configured before production deployment.
- [x] Implement authenticated password change with current-password verification and all-session revocation.
- [x] Add an explicit-environment initial super-admin seed command; remove demo-login fallback from the frontend login request.
- [x] Add authentication and user-management integration tests for credentials, organization isolation, role gates, token rotation/revocation, and password reset/change.

## Phase 2 — Organization and core reference data

- [x] Persist organization settings: name, school/company/both mode, timezone, grace minutes, debounce seconds, minimum confidence, and scan-retention days.
- [x] Implement settings read/update endpoints with validation and authorization.
- [x] Persist organization-scoped sites/locations, groups (classes/departments/teams), parent group relationships, and optional supervisors.
- [x] Implement site listing/create/update and group listing/create/update/archive operations; enforce tenant references, hierarchy, and archive-with-members checks.
- [x] Persist people with unique organization-scoped person code, contact information, student/employee-specific fields, group, active state, and consent evidence.
- [x] Implement people list/search/filter, detail, create, update, deactivate/reactivate. Permanent deletion remains deferred to privacy/retention policy.
- [ ] Implement optional profile-photo upload only if the product intends to support it; deferred until file storage and retention decisions are made. Removed the non-functional upload control from the current person form.
- [x] Implement bulk CSV import as a server-side validate/preview/commit workflow with row-level errors, duplicate detection, idempotent commit, row/size limits, and per-row results.
- [x] Record consent evidence (who/when/source) as changes are made. Enforce consent during enrollment when implementing the enrollment API.
- [x] Test invalid references, duplicate codes, import idempotency/duplicate handling, consent evidence, and role/group-scoped access.

## Phase 3 — Attendance configuration and schedules

- [x] Persist courses and link each course to a group and teacher.
- [x] Persist timetable slots with weekday, start/end time, room, course, and effective dates; validate overlaps.
- [x] Persist employee shifts, working days, grace periods, and effective dates.
- [x] Persist site-specific holidays and dates.
- [x] Implement tenant-authorized read/create/update/archive endpoints for courses, timetable, shifts, and holidays.
- [ ] Define and test device/site/room/time-to-session mapping and daylight-saving attendance behavior; blocked until device/site protocol details are confirmed.

## Phase 4 — Devices and device-to-server protocol

- [ ] Device metadata, registration, authentication, heartbeat, config, and command endpoints are intentionally deferred. User selected “defer device endpoints until firmware protocol is confirmed”; no device secrets or simulated hardware results are provided.
- [ ] Verify AMB82-Mini authentication, heartbeat/scan payloads, acknowledgement, retry, clock, offline queue, and payload limits with actual firmware before enabling integration.

## Phase 5 — Scans, exceptions, and attendance derivation

- [x] Add immutable scan-event persistence and tenant indexes; scan ingestion is not exposed until device auth is confirmed.
- [ ] Implement authenticated, idempotent device scan ingestion and classification; blocked by Phase 4 firmware contract.
- [ ] Define duplicate/debounce thresholds, IN/OUT behavior, and device-to-session derivation; blocked by Phase 4.
- [ ] Derive attendance records from accepted scans; current API supports persisted-record reads/corrections but has no scan-driven derivation.
- [ ] Implement scheduled absence/excused calculation with schedules, shifts, holidays, approved leave, timezone, and approved cut-off.
- [x] Persist exception resolution status/note/actor/time; enforce tenant and group scope and make repeat resolutions idempotent.
- [x] Implement attendance list/detail queries by date, status, person, and group with pagination and scope. Session schedule APIs exist; session-to-attendance matching remains blocked.
- [x] Implement corrections with reason, previous/new status, actor/time, and immutable history.
- [ ] Test hardware ingestion, derivation, and absence boundaries after a device protocol and attendance rules are confirmed.

## Phase 6 — Enrollment and privacy operations

- [ ] Enrollment persistence and commands remain blocked with device protocol; frontend now clearly disables the simulated timer/success path.
- [ ] Enforce active person/device, current consent, permission, and group scope at enrollment when device endpoints are enabled.
- [x] Preserve the no-server-biometric-template rule; the server stores consent evidence only.
- [x] Implement tenant-scoped privacy deletion request creation, approval/rejection, and audit evidence. Approval does not purge records or represent device deletion acknowledgement.
- [ ] Define deactivation/deletion effects, approved retention, and backup policy before permanent deletion.
- [ ] Test real device retries/acknowledgements and deletion completion after firmware and retention decisions.

## Phase 7 — Leave, dashboards, live feed, and notifications

- [x] Persist leave requests with person/date range/type/reason/status/requester/reviewer/time.
- [x] Implement leave list/create/review endpoints. Approved leave is stored but cannot affect absence derivation until the absent job is implemented.
- [x] Implement dashboard aggregates from persisted attendance for active people, statuses, rate, exceptions, seven-day trend, group rates, and top absentees. Device health remains unavailable pending protocol.
- [x] Apply role/group scope to dashboard, people, attendance, and exception reads; organization-timezone date selection is supported.
- [x] Implement Server-Sent Events with `Last-Event-ID` replay. Removed the mock eight-second generator.
- [x] Persist per-user notifications and read/unread operations. Event-triggered notification creation awaits real scan/device/enrollment events.
- [x] Test dashboard aggregates from persisted records and live event replay.

## Phase 8 — Reports, exports, audit, and retention

- [x] Implement attendance/person-history/exception report reads with date/group/person filters; device-health endpoint reports the firmware blocker.
- [x] Implement server-filtered CSV export with escaping/formula-injection protection.
- [x] Implement genuine XLSX attendance exports; PDF is not selected for this release.
- [x] Implement scheduled attendance report CRUD, timezone-aware daily/weekly/monthly execution, active-member recipients, SMTP delivery, durable delivery logs, and failure reporting.
- [ ] Complete audit coverage for all authentication/admin actions. Current append-only audit records cover corrections, exceptions, leave, exports, scheduled reports, and privacy requests; user/people/settings/device events still need coverage.
- [x] Implement authorized paginated audit reads without secret/biometric fields.
- [ ] Retention/deletion jobs intentionally remain disabled until the user supplies custom retention periods and applicable legal policy.
- [x] Test report authorization/export file shape, scheduler success, privacy request state, and audit reads; failure/retention boundary coverage remains.

## Phase 9 — Frontend integration and end-to-end verification

- [x] Shared frontend HTTP client handles bearer/org headers, typed envelope parsing, errors, refresh rotation, and session clearing.
- [x] Remove remaining mockApi usage and the unreferenced mock data store. Device/enrollment behavior remains intentionally gated rather than simulated.
- [ ] Finish loading/error/mutation states and re-fetch consistency across every page.
- [ ] Complete end-to-end screen wiring and add frontend API tests.
- [x] Removed simulated live scans, heartbeat, and enrollment outcomes; device and enrollment screens explicitly state the firmware blocker.
- [ ] Run complete local admin-to-device scan workflow after the firmware contract is supplied; run other end-to-end flows with configured SMTP/MongoDB.
- [ ] Verify production build/configuration, CORS, database migrations/indexes, logs/monitoring, backups/restore, and deployment runbooks before release.

Latest local verification: frontend lint and production build pass; backend integration suite passes after fixing the invalid overnight-shift validation case; `npm audit` reports zero vulnerabilities. Full production/end-to-end verification remains outstanding.

## Suggested build order

1. Phase 0 setup and contract, then Phase 1 authentication/authorization.
2. Phase 2 people/groups/settings, followed by Phase 3 schedules.
3. Phase 4 device identity/protocol, then Phase 5 scan ingestion and attendance rules.
4. Phase 6 enrollment/privacy and Phase 7 leave/dashboard/live feed/notifications.
5. Phase 8 reports/audit/retention, then Phase 9 full frontend integration and release verification.

## Decisions to confirm before implementation

- [x] Multiple organizations per deployment, MongoDB, and bearer access/refresh tokens confirmed.
- [x] SMTP email for scheduled reports; CSV and XLSX exports; Server-Sent Events selected.
- [ ] Supply the exact AMB82-Mini firmware payloads, authentication method, acknowledgements, and retry behavior before enabling device routes.
- [ ] Supply custom retention periods and the applicable consent, biometric privacy, and deletion policy before enabling purge jobs.
- [ ] Decide production hosting/backups and optional photo/file storage.
