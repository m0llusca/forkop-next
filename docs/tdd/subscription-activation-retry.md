# Retry failed subscription activation

A subscription refresh can update its cache and timestamp before rebuilding
the sing-box configuration. If activation fails, the next request can
download the same subscription, classify it as unchanged and leave the
previous configuration running. This can also happen when the generated file
was replaced before the core reload failed.

The subscription worker records an activation marker under the existing
update and reload locks. A pending activation is retried on the next worker
invocation, including when no download is due. Recovery treats the prior
running configuration as unknown and requests a reload with verification
that the previous process has been replaced when its PID is available.
A normal unchanged refresh clears the provisional marker. A changed
refresh clears it after activation and runtime-state updates succeed.

## Regression evidence

The fixture uses pinned Linux ucode, real UCI, the subscription cache, the
scheduler and filesystem locks. A loopback HTTP server serves the
subscription. The hardware and sing-box activation steps use test fixtures.

```sh
python3 -m unittest discover -s tests/backend -p test_subscription_activation_retry.py -v
bash tests/updates_due.sh
ucode -S -c -o /dev/null forkop/files/usr/lib/components/updates.uc
```

- RED on `7ca3bd6`. The first due refresh saved a new generated file and
  failed to activate it. An identical next due refresh returned success
  while the previous configuration remained active.
- An intermediate version recovered that pending configuration and also
  reported success when its newer download contained an invalid subscription.
  The test reproduced the incorrect exit status.
- A later fixture activated configuration B, then failed to start Priority.
  When the next update generated the original configuration A, the matching
  hash skipped reload and left B active. Forcing a reload with equal hashes
  still returned before replacing the process. The pending recovery now
  waits for the replacement and activates A.
- GREEN. The next identical refresh activates the cached configuration.
  An additional unchanged refresh skips further activation. A pending
  activation also retries before the next download is due and preserves its
  timestamp. A failed newer download retains its failure status and
  timestamp even when the worker recovers an older accepted configuration.
  All four fixture tests passed, as did the scheduler checks and strict
  compilation.

The marker is stored in the runtime directory. On reboot Forkop builds the
configuration from its startup cache. If a step after a successful core
reload fails, the next subscription worker can repeat the core reload.
