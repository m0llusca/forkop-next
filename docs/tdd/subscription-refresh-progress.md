# Subscription refresh progress and candidate generation

## Progress

The worker publishes the current phase through the existing subscription job
and shared UI action state. It registers its own PID before it starts the
subscription operation. Phase changes are written atomically. Successful and
failed jobs publish a terminal phase, including stale jobs.

A local integration fixture holds the reload lock, download response,
generator and activation in turn while polling the public job status.
The baseline failed because the phase was absent. With the change each step
reports its own phase and successful activation publishes `succeeded`.
Existing subscription activation retry tests still exercise the same worker
implementation.

## Captured input digest

Large preview inputs are hashed with the existing native SHA-256 utility.
The worker passes the exact captured bytes through an anonymous temporary
descriptor in the OpenWrt tmpfs. The utility receives no payload or source
path in its arguments. Small inputs and native failures use the existing
interpreter implementation.

The regression fixture captures bytes containing CRLF, NUL and non-ASCII
data, replaces the source, and checks the original digest against Python's
SHA-256. The baseline matched the digest but never invoked native hashing.
The updated module used native hashing and also preserved the digest when
the native utility failed. All existing Extended Preview checks passed.

Synthetic subscriptions were generated from existing normalized caches on
the pinned Linux ARM64 backend test environment. These are candidate
generation times, measured as the median of three runs per variant.

| Nodes | Cached JSON bytes | Before | After |
| --- | ---: | ---: | ---: |
| 1,024 | 264,121 | 3.652 s | 0.705 s |
| 4,096 | 1,059,769 | 13.309 s | 1.765 s |

A paired run on the same paths produced byte-identical sing-box candidates
and section cache records at both sizes. The benchmark isolates local
candidate generation from WAN downloads and process replacement.

```sh
python3 -m unittest discover -s tests/backend -p test_preview_input_digest.py -v
python3 -m unittest discover -s tests/backend -p test_extended_preview.py -v
python3 -m unittest discover -s tests/backend -p test_subscription_activation_retry.py -v
bash tests/subscription_update_job.sh
bash tests/subscription_update_reload.sh
```
