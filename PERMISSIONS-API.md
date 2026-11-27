# Per-session approval and sandbox network settings

`GET /api/threads/:id/permissions` reads the saved preference. `PUT` accepts
`{"mode":"auto"}`, `{"mode":"manual"}`, `{"mode":"bypass"}`, or `{"mode":null}`,
and/or `{"networkAccess":true|false|null}`. At least one field is required.
Sandbox network access defaults to `true`; a per-thread `null` follows the global default.
Mode-only writes preserve the saved network preference, and network-only writes preserve mode.
The routes require the existing Viewer browser login, and PUT requires the
Viewer origin. They are not exposed through the agent MCP or vault plugin.

| Mode | Reviewer | Approval policy | Sandbox | Network |
| --- | --- | --- | --- | --- |
| auto | Native automatic reviewer | on-request | workspace-write | Thread preference or global default |
| manual | User | on-request | workspace-write | Thread preference or global default |
| bypass | User (no approval requests) | never | danger-full-access | Always allowed |
| null | Follow Viewer default | on-request | workspace-write | Thread preference or global default |

Bypass disables both approval requests and sandbox restrictions for subsequent
turns. It does not override host or organization restrictions; a native backend
rejection is propagated. Manual mode avoids model-based approval while retaining
the workspace sandbox.

Settings are persisted under `thread-permissions` in the Viewer data directory, keyed by
the logical session ID (with native IDs read for legacy compatibility). Hybrid runtime
bindings share the session preference. Delegated children do not inherit bypass. This API currently
supports both backends. New threads default to auto review.

The thread response includes saved `networkAccess`, `effectiveNetworkAccess`,
`defaultNetworkAccess`, and `effectiveOn: "nextTurn"`: it reports the preference,
not evidence that a running native turn changed. End or interrupt active turns
and pause active Goals/Watchdogs before PUT. Busy, uncertain, or approval-pending
threads return 409. Subsequent normal turns, Goal activation, and thread resume
pass the chosen settings to the selected backend. Resetting to auto/manual restores the
workspace sandbox in those requests. Existing actions are never replayed.

Hosted writable subagents inherit the parent network policy and use native `on-request`
approvals with the user reviewer. Their elevation requests appear in the root session,
with runtime/model/role metadata; decisions return to the child backend. Requests are
cleared on resolution, turn completion, child stop, root archive, or runtime disconnect.

The browser composer shows approval and network selectors next to Mode. Changes are saved
immediately for the next turn. The vault plugin does not expose this API.

## Viewer default and review failure recovery

`GET/PUT /api/permissions/default` reads or patches `{ "mode": "auto" | "manual", "networkAccess": boolean }` in `default-permissions.json`. At least one field is required; omitted fields are preserved. An absent file means `{ "mode": "auto", "networkAccess": true }`. Legacy mode-only files also default network access to `true`. Per-thread choices take precedence; a null choice follows this Viewer default, not the native CLI configuration. The browser exposes this under More actions → Default approval. Global bypass is not offered.

Native `item/autoApprovalReview/completed` notifications produce a failure prompt for capacity errors, transport errors, timeouts or denied assessments. Ordinary model errors and cancelled/stale reviews do not trigger a bypass prompt. The sidebar marks the affected session. A browser reload retains the prompt while the backend remains running; pending prompts are not persisted across backend restarts.

`POST /api/threads/:id/permissions/fallback` accepts `{ "failureId": "…", "mode": "manual" | "bypass" | "dismiss" }`. It requires the current failure ID and browser origin. Dismiss keeps the current policy. A switch pauses the Goal and active Watchdog, interrupts an active turn and verifies that it stopped, then saves the per-thread mode for the next turn. Failed/unconfirmed interruption leaves permissions unchanged. It does not approve or replay the failed operation, start a new turn, resume the Goal, or change the global default. These routes remain unavailable to agent MCP and the vault plugin.
