--------------------------- MODULE ObsBridgeTimer ---------------------------
EXTENDS Naturals

CONSTANTS
  MaxDrops,
  MaxTriggers,
  MaxHideFails,
  ClearBeforeHide

VARIABLES
  conn,
  drops,
  triggers,
  hideFails,
  obsToggle,
  localToggle,
  toggleCmdDone,
  togglePhase,
  toggleSent,
  obsVisible,
  activeGen,
  pendingHideGen,
  showPhase,
  hidePhase,
  hideInflightGen,
  staleTimerQueued,
  staleHidePerformed

vars == <<
  conn, drops, triggers, hideFails,
  obsToggle, localToggle, toggleCmdDone, togglePhase, toggleSent,
  obsVisible, activeGen, pendingHideGen, showPhase, hidePhase,
  hideInflightGen, staleTimerQueued, staleHidePerformed
>>

BoolStr(b) == IF b THEN "true" ELSE "false"

TypeOK ==
  /\ conn \in {"synced", "connecting", "disconnected"}
  /\ drops \in 0..MaxDrops
  /\ triggers \in 0..MaxTriggers
  /\ hideFails \in 0..MaxHideFails
  /\ obsToggle \in BOOLEAN
  /\ localToggle \in {"false", "true", "unknown"}
  /\ toggleCmdDone \in BOOLEAN
  /\ togglePhase \in {"idle", "inflight", "unknown"}
  /\ toggleSent \in 0..2
  /\ obsVisible \in BOOLEAN
  /\ activeGen \in 0..MaxTriggers
  /\ pendingHideGen \in 0..MaxTriggers
  /\ showPhase \in {"idle", "inflight", "unknown"}
  /\ hidePhase \in {"idle", "inflight"}
  /\ hideInflightGen \in 0..MaxTriggers
  /\ staleTimerQueued \in 0..MaxTriggers
  /\ staleHidePerformed \in BOOLEAN

Init ==
  /\ conn = "synced"
  /\ drops = 0
  /\ triggers = 0
  /\ hideFails = 0
  /\ obsToggle = FALSE
  /\ localToggle = "false"
  /\ toggleCmdDone = FALSE
  /\ togglePhase = "idle"
  /\ toggleSent = 0
  /\ obsVisible = FALSE
  /\ activeGen = 0
  /\ pendingHideGen = 0
  /\ showPhase = "idle"
  /\ hidePhase = "idle"
  /\ hideInflightGen = 0
  /\ staleTimerQueued = 0
  /\ staleHidePerformed = FALSE

\* ---- External toggle write (never auto-retried after unknown outcome) ----

IssueToggle ==
  /\ conn = "synced"
  /\ ~toggleCmdDone
  /\ togglePhase = "idle"
  /\ toggleCmdDone' = TRUE
  /\ togglePhase' = "inflight"
  /\ toggleSent' = toggleSent + 1
  /\ localToggle' = "unknown"
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle,
       obsVisible, activeGen, pendingHideGen, showPhase, hidePhase,
       hideInflightGen, staleTimerQueued, staleHidePerformed
     >>

ObsApplyToggleAndReply ==
  /\ conn = "synced"
  /\ togglePhase = "inflight"
  /\ obsToggle' = ~obsToggle
  /\ localToggle' = BoolStr(~obsToggle)
  /\ togglePhase' = "idle"
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, toggleCmdDone, toggleSent,
       obsVisible, activeGen, pendingHideGen, showPhase, hidePhase,
       hideInflightGen, staleTimerQueued, staleHidePerformed
     >>

\* Guard flip anchor: no-resend-guard (must occur exactly once in this file)
ResendToggleAfterUnknown ==
  /\ conn = "connecting"
  /\ togglePhase = "unknown"
  /\ FALSE
  /\ toggleSent < 2
  /\ toggleSent' = toggleSent + 1
  /\ togglePhase' = "inflight"
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       obsVisible, activeGen, pendingHideGen, showPhase, hidePhase,
       hideInflightGen, staleTimerQueued, staleHidePerformed
     >>

\* ---- Lower-third show + fenced hide timer + pending-hide reconciliation ----

BeginShow ==
  /\ conn = "synced"
  /\ triggers < MaxTriggers
  /\ showPhase = "idle"
  /\ hidePhase = "idle"
  /\ LET nextGen == activeGen + 1 IN
     /\ activeGen' = nextGen
     /\ triggers' = triggers + 1
     /\ pendingHideGen' = nextGen
     /\ showPhase' = "inflight"
     /\ staleTimerQueued' = IF pendingHideGen > 0 THEN pendingHideGen ELSE staleTimerQueued
  /\ UNCHANGED <<
       conn, drops, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, obsVisible, hidePhase, hideInflightGen,
       staleHidePerformed
     >>

ConfirmShow ==
  /\ conn = "synced"
  /\ showPhase = "inflight"
  /\ obsVisible' = TRUE
  /\ showPhase' = "idle"
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, activeGen, pendingHideGen, hidePhase,
       hideInflightGen, staleTimerQueued, staleHidePerformed
     >>

StartTimerHide ==
  /\ conn = "synced"
  /\ showPhase = "idle"
  /\ hidePhase = "idle"
  /\ pendingHideGen > 0
  /\ pendingHideGen = activeGen
  /\ hidePhase' = "inflight"
  /\ hideInflightGen' = pendingHideGen
  /\ pendingHideGen' = IF ClearBeforeHide THEN 0 ELSE pendingHideGen
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, obsVisible, activeGen, showPhase,
       staleTimerQueued, staleHidePerformed
     >>

ConfirmTimerHide ==
  /\ conn = "synced"
  /\ hidePhase = "inflight"
  /\ hideInflightGen = activeGen
  /\ obsVisible' = FALSE
  /\ hidePhase' = "idle"
  /\ hideInflightGen' = 0
  /\ pendingHideGen' = IF pendingHideGen = hideInflightGen THEN 0 ELSE pendingHideGen
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, activeGen, showPhase,
       staleTimerQueued, staleHidePerformed
     >>

FailTimerHide ==
  /\ conn = "synced"
  /\ hidePhase = "inflight"
  /\ hideFails < MaxHideFails
  /\ hideFails' = hideFails + 1
  /\ hidePhase' = "idle"
  /\ hideInflightGen' = 0
  \* Keep pendingHideGen intact so the next tick reconciles the owed hide.
  /\ UNCHANGED <<
       conn, drops, triggers, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, obsVisible, activeGen, pendingHideGen, showPhase,
       staleTimerQueued, staleHidePerformed
     >>

\* Guard flip anchor: stale-timer-guard (must occur exactly once in this file)
FireStaleTimer ==
  /\ conn = "synced"
  /\ staleTimerQueued > 0
  /\ staleTimerQueued = activeGen
  /\ obsVisible' = FALSE
  /\ staleHidePerformed' = (staleTimerQueued < activeGen /\ obsVisible)
  /\ staleTimerQueued' = 0
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, activeGen, pendingHideGen, showPhase,
       hidePhase, hideInflightGen
     >>

DropStaleTimer ==
  /\ staleTimerQueued > 0
  /\ staleTimerQueued < activeGen
  /\ staleTimerQueued' = 0
  /\ UNCHANGED <<
       conn, drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, obsVisible, activeGen, pendingHideGen,
       showPhase, hidePhase, hideInflightGen, staleHidePerformed
     >>

\* ---- Socket drop (including post-apply lost reply), reconnect, and sync ----

DropConnection ==
  /\ conn = "synced"
  /\ drops < MaxDrops
  /\ drops' = drops + 1
  /\ conn' = "disconnected"
  \* If a toggle was in flight, OBS may or may not have applied it before closing.
  /\ IF togglePhase = "inflight"
       THEN /\ obsToggle' \in BOOLEAN
            /\ localToggle' = "unknown"
            /\ togglePhase' = "unknown"
       ELSE /\ UNCHANGED <<obsToggle, localToggle, togglePhase>>
  \* If a show was in flight, OBS may or may not have applied it; keep pendingHideGen.
  /\ IF showPhase = "inflight"
       THEN /\ obsVisible' \in BOOLEAN
            /\ showPhase' = "unknown"
       ELSE /\ UNCHANGED <<obsVisible, showPhase>>
  /\ hidePhase' = "idle"
  /\ hideInflightGen' = 0
  /\ UNCHANGED <<
       triggers, hideFails, toggleCmdDone, toggleSent,
       activeGen, pendingHideGen, staleTimerQueued, staleHidePerformed
     >>

Reconnect ==
  /\ conn = "disconnected"
  /\ conn' = "connecting"
  /\ UNCHANGED <<
       drops, triggers, hideFails, obsToggle, localToggle, toggleCmdDone,
       togglePhase, toggleSent, obsVisible, activeGen, pendingHideGen,
       showPhase, hidePhase, hideInflightGen, staleTimerQueued, staleHidePerformed
     >>

\* Guard flip anchor: sync-toggle-guard (must occur exactly once in this file)
SyncAfterReconnect ==
  /\ conn = "connecting"
  /\ conn' = "synced"
  /\ localToggle' = BoolStr(obsToggle)
  /\ togglePhase' = "idle"
  /\ showPhase' = "idle"
  /\ pendingHideGen' = IF obsVisible THEN activeGen ELSE 0
  /\ UNCHANGED <<
       drops, triggers, hideFails, obsToggle, toggleCmdDone, toggleSent,
       obsVisible, activeGen, hidePhase, hideInflightGen,
       staleTimerQueued, staleHidePerformed
     >>

Next ==
  \/ IssueToggle
  \/ ObsApplyToggleAndReply
  \/ ResendToggleAfterUnknown
  \/ BeginShow
  \/ ConfirmShow
  \/ StartTimerHide
  \/ ConfirmTimerHide
  \/ FailTimerHide
  \/ FireStaleTimer
  \/ DropStaleTimer
  \/ DropConnection
  \/ Reconnect
  \/ SyncAfterReconnect

Spec == Init /\ [][Next]_vars

LiveSpec ==
  Spec
  /\ WF_vars(ObsApplyToggleAndReply)
  /\ WF_vars(ConfirmShow)
  /\ WF_vars(StartTimerHide)
  /\ WF_vars(ConfirmTimerHide)
  /\ WF_vars(DropStaleTimer)
  /\ WF_vars(Reconnect)
  /\ WF_vars(SyncAfterReconnect)

\* ---- Invariants ----

\* Every variable stays within its finite domain.
TypeOKInv == TypeOK

\* A single toggle command never triggers an automatic resend after an unknown outcome.
NoAutoToggleResend == toggleSent <= 1

\* Whenever connected and no toggle RPC is in flight, local toggle state matches OBS.
KnownMatchesObsWhenSynced ==
  (conn = "synced" /\ togglePhase = "idle") => (localToggle = BoolStr(obsToggle))

\* A stale generation timer tick never hides a newer active lower-third generation.
NoStaleTimerHide == ~staleHidePerformed

\* Whenever OBS may still be showing the overlay (or a show write is unconfirmed),
\* the bridge still holds the owed hide obligation for the active generation.
OwedIsFindable ==
  (obsVisible \/ showPhase = "inflight" \/ showPhase = "unknown")
    => (pendingHideGen = activeGen /\ activeGen > 0)

\* ---- Liveness ----

\* Under fairness and bounded drops/hide errors, the bridge reconnects, agrees with
\* OBS on toggle state, and finishes hiding every triggered lower third.
EventuallyReconciled ==
  <>[] (
    conn = "synced"
    /\ togglePhase = "idle"
    /\ localToggle = BoolStr(obsToggle)
    /\ obsVisible = FALSE
    /\ pendingHideGen = 0
    /\ showPhase = "idle"
    /\ hidePhase = "idle"
    /\ staleTimerQueued = 0
  )

=============================================================================
