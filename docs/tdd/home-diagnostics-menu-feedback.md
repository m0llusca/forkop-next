# Home and Diagnostics feedback

Home sends a connectivity probe only after an explicit button click or Enter
in the domain input. Both routes share validation and the busy guard. The
result still describes the submitted domain after the input changes. A tab
switch keeps pending and completed probe evidence. A confirmed route or
runtime change invalidates it. Losing runtime transport leaves any older
probe visible as evidence from its original check. The service line shows
the last known state as historical and disables service controls until a
fresh state is available.

Diagnostics retains the last completed checks while navigating across tabs.
The completion label records when the UI run finished. A configuration event,
observed running-state transition, or completed service mutation marks the
snapshot stale. A fresh run replaces the old snapshot. Returning during a run
keeps the original runner rather than resuming from storage a second time.

Overflow actions restore focus only when it was in the closing popover and
the original trigger is still available. Escape closes the popover and follows
the same trigger validity check. An action that focuses a destination keeps
that focus. The settings labels identify the main DNS resolver and its
selected routing rule. Existing UCI keys and behavior are preserved.

## Regression evidence

- RED on `b1aca4a`. The Home tests reproduced an ignored Enter key, an
  invalidated probe after navigation, and live-looking runtime after losing
  transport. Diagnostics had no completion marker and started the same check
  again when revisiting an active run. Focus stayed on a now-closed menu item.
- GREEN. Mounted controller tests preserve diagnostic evidence across tabs,
  mark it stale on a configuration change or a confirmed hidden-tab reload,
  and allow a new run to replace it. The native Home adapter fixture verifies
  shared failure and recovery notification even without a new runtime event.
  Menu fixtures also cover a detached/hidden trigger and action-driven focus.
- The focused suite covered 147 tests on a synthetic DOM. Router access and
  browser-native timing were outside these checks.
