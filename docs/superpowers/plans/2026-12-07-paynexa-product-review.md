# Paynexa Product Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align the existing Paynexa frontend with the implemented backend contracts and deliver a responsive, professional operational product surface without changing persistent identity contracts.

**Architecture:** Keep Express and the vanilla frontend. Introduce a small frontend view/state layer inside the existing public assets, with one API helper, shared render helpers, and permission-aware views. Add no new backend route unless a tested gap blocks an already-defined requirement.

**Tech Stack:** Node.js 20, Express, native JavaScript, HTML/CSS, PostgreSQL/Redis contracts unchanged, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-07-paynexa-product-review-design.md`

## Global Constraints

- Preserve authentication, authorization, CSRF, audit and account isolation.
- Do not execute database migrations or deploy to Render.
- Do not alter historical migrations or rename `MERCHANT`/`merchant_id` blindly.
- Do not introduce fake metrics or sensitive operational payloads.
- Do not add PIN, OTP or approval-code collection/transmission.
- Keep the current stack and avoid new dependencies.

## Review Focus

- PENDING/SUSPENDED sessions must not render protected navigation or call protected data endpoints; test in frontend contract tests and existing auth tests.
- Account-scoped history/device data must not be mixed with admin data; preserve existing backend tests and verify endpoint calls from each view.
- Loading, empty and error states must be visible instead of stale data; test DOM helpers with fixture responses.
- Mobile navigation and dense tables must remain usable at 390px; verify with browser or DOM/CSS inspection.
- New terminology must not leak into user-facing copy; scan source/docs and add a regression assertion.

### Task 1: Architecture and terminology guardrails

**Files:**
- Create: `docs/superpowers/specs/2026-12-07-paynexa-product-review-design.md`
- Create: `docs/superpowers/plans/2026-12-07-paynexa-product-review.md`
- Test: `backend/tests/frontend-contract.test.js`

- [ ] Write a failing regression test that asserts the public HTML/JS contains the required views, loading/error hooks, and no user-facing `comerciante`/`merchant` copy.
- [ ] Run the focused test and confirm it fails because the new shell/views are absent.
- [ ] Add the minimum contract markers while implementing the shell in Task 2.
- [ ] Run the focused test and the full suite.

### Task 2: Responsive application shell and authentication

**Files:**
- Modify: `frontend/public/index.html`
- Modify: `frontend/public/css/styles.css`
- Modify: `frontend/public/js/app.js`

**Interfaces:** `renderAccount(user)`, `api(path, options)`, existing `/api/auth/*` contracts.

- [ ] Write/extend failing DOM/source assertions for sidebar navigation, account status states, accessible labels and no emojis.
- [ ] Verify red.
- [ ] Replace the current page structure with an auth view plus authenticated shell: sidebar, topbar, view outlet, notice/live region, loading and empty primitives.
- [ ] Implement the dark finance token system, focus states, responsive breakpoints and reduced-motion behavior.
- [ ] Keep login/register/logout and PENDING/ACTIVE/SUSPENDED behavior on the existing API.
- [ ] Verify focused and full tests.

### Task 3: Dashboard and operations views

**Files:**
- Modify: `frontend/public/index.html`
- Modify: `frontend/public/js/app.js`
- Modify: `frontend/public/css/styles.css`
- Test: `backend/tests/frontend-contract.test.js`

- [ ] Add failing assertions for today/yesterday/total/completed/failed labels, real dashboard endpoints, filter/pagination controls and operation detail fields.
- [ ] Verify red.
- [ ] Implement dashboard and operations renderers using `/api/dashboard/admin|operations`, `/api/transactions/history`, and `/api/transactions/:id`; derive today/yesterday from returned `byPeriod` without inventing values.
- [ ] Add functional filters, pagination, detail drawer, loading, empty and API error states.
- [ ] Verify green and preserve safe attempt/event field handling.

### Task 4: Devices, administration and definitions views

**Files:**
- Modify: `frontend/public/index.html`
- Modify: `frontend/public/js/app.js`
- Modify: `frontend/public/css/styles.css`
- Test: `backend/tests/frontend-contract.test.js`

- [ ] Add failing assertions for `/api/devices`, `/api/users`, status mutation calls, permission-aware navigation and read-only account settings.
- [ ] Verify red.
- [ ] Implement devices list/detail/revoke UI using only supported fields and admin account management using existing user endpoints.
- [ ] Implement definitions as account information and session controls only; do not add unsupported editable fields.
- [ ] Verify green and ensure suspended/pending users cannot trigger protected view loads.

### Task 5: Validation, review and delivery

**Files:**
- Modify only files proven necessary by verification.

- [ ] Run `npm test` and record the complete result.
- [ ] Start the local server and verify `/health`, auth, dashboard/history/devices/users HTTP flows with safe fixtures where available.
- [ ] Verify desktop/mobile UI, navigation, filters, detail, loading/error states, focus and console/network behavior with browser tooling when available.
- [ ] Run terminology/secrets/diff review; ensure `.env`, backups, temp files and unrelated changes are not staged.
- [ ] Commit with clear messages, push `feature/paynexa-fase-2`, and report commit hashes only after fresh verification.
