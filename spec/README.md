# ObsBridgeTimer specification

Models the OBS WebSocket external toggle write and lower-third hide-timer subset replaced in `engine/src/obs.ts` (originally `bin/obs-bridge.py:685-762, 794-830, 887-904`).

## Bounds and assumptions
- Bounds: `MaxDrops = 1`, `MaxTriggers = 2`, `MaxHideFails = 1` (`366` distinct states, `queue_empty: true`, safety floor `min_states: 300`). Results are checked at these bounds, not proved unbounded.
- Assumptions:
  1. Toggle commands (`ToggleInputMute`, `ToggleStream`, `ToggleRecord`, `ToggleRecordPause`) are sent at most once per user command. After a disconnect mid-request, `ReconnectAndSync` re-reads OBS state instead of guessing or resending.
  2. `pendingHide` (scene, itemId, generation, dueAt) is recorded before `SetSceneItemEnabled(true)` and kept across failed hide requests and disconnects. It is cleared only after `SetSceneItemEnabled(false)` succeeds, after sync confirms the item is already hidden, or when a newer trigger supersedes the generation.
  3. The weaker-assumption config `spec/ObsBridgeTimerClearBeforeHide.cfg` sets `ClearBeforeHide = TRUE`, reproducing the old bug (`obs-bridge.py:891-904` / pre-fix `obs.ts`) where `autoHide` was cleared before the hide request succeeded and errors were swallowed. Expected result: `counterexample` violating `OwedIsFindable`.
  4. Backstop in production: every reconnect runs `SyncFullState` (reading `GetSceneItemList`, `GetInputMute`, `GetStreamStatus`, `GetRecordStatus`) and immediately reconciles any `pendingHide` whose `sceneItemEnabled` is still true.

## Invariants
- `TypeOKInv`: every state variable remains within its finite domain.
- `NoAutoToggleResend`: a single toggle command never triggers an automatic resend after an unknown outcome.
- `KnownMatchesObsWhenSynced`: whenever connected with no toggle RPC in flight, local toggle state equals OBS's authoritative state.
- `NoStaleTimerHide`: an old timer generation (`staleTimerQueued < activeGen`) never hides a newer lower-third generation.
- `OwedIsFindable`: whenever OBS may still be showing the overlay (or a show write is unconfirmed), `pendingHideGen = activeGen` and `activeGen > 0`.

## Liveness
- `EventuallyReconciled`: under weak fairness on progress actions and bounded drops/hide failures, the bridge reconnects, matches OBS toggle state, and hides every triggered lower third.

## Action map
| Spec action | Source function | `await` / event boundary |
| --- | --- | --- |
| `IssueToggle` | `engine/src/obs.ts` (`runCommand` toggle cases) | `ws.send` (`op: 6`) |
| `ObsApplyToggleAndReply` | `engine/src/obs.ts` (`obsMachine` `RESPONSE_RECEIVED`) | `Deferred.await` (`op: 7`) |
| `BeginShow` / `ConfirmShow` | `engine/src/obs.ts` (`trigger_lower_third`) | `pendingHide` armed before `SetSceneItemEnabled(true)` |
| `StartTimerHide` / `ConfirmTimerHide` / `FailTimerHide` | `engine/src/obs.ts` (`reconcilePendingHide`) | `SetSceneItemEnabled(false)` confirms before clearing `pendingHide` |
| `DropStaleTimer` | `engine/src/obs.ts` (`obsMachine` `HIDE_TIMER_FIRED`) | generation check `event.gen === context.lowerThirdGen` |
| `DropConnection` / `Reconnect` / `SyncAfterReconnect` | `engine/src/obs.ts` (`obsMachine` `DISCONNECTED` -> `connecting` -> `syncing` -> `connected`) | socket close -> Hello/Identify -> `GetSceneList` / `GetInputMute` / `GetSceneItemList` |

## Guard flips and twins
| Flip | Invariant | Twin test | Mutation check |
| --- | --- | --- | --- |
| `no-resend-guard` | `NoAutoToggleResend` | `tests/obs-bridge-protocol.test.mts` ("never resends a toggle after lost reply and re-reads state on reconnect") | `proof-pack.py mutation` |
| `sync-toggle-guard` | `KnownMatchesObsWhenSynced` | `tests/obs-bridge-protocol.test.mts` ("never resends a toggle after lost reply and re-reads state on reconnect") | `proof-pack.py mutation` |
| `stale-timer-guard` | `NoStaleTimerHide` | `tests/obs-bridge-protocol.test.mts` ("fences stale lower-third timer generations") | `proof-pack.py mutation` |
| `clear-before-hide-guard` | `OwedIsFindable` | `tests/obs-bridge-protocol.test.mts` ("retains pending hide across failures and disconnects until confirmed") | `proof-pack.py mutation` |
