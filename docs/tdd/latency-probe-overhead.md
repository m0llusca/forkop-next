# Bulk latency probe overhead

Bulk latency checks previously started an extra ucode process to encode each
tag and another to publish each completed transfer. Encoding and validating
the tags now happen in the existing process. Progress is written at the start,
at the first completed transfer, and at completion. Intermediate writes are
at least 150 ms apart on a monotonic clock.

The bulk worker still runs at most four Clash requests in parallel and finishes
ordinary nodes before URLTest groups. The configured test URL, per-probe
timeout, and delay reported by the controller retain their meanings. The
controller metadata request now has a 2-second connect limit and a 5-second
total limit. Missing metadata completes the job with all requested tags marked
failed.

## Measurement

Seven alternating runs compared baseline `ae2739acca49` and the change in the
same network-isolated Linux container with pinned ucode. A loopback Clash
fixture returned the same 12 ms sample for all 64 tags in both versions.

| Measurement | Before | After |
| --- | ---: | ---: |
| Median elapsed time of the full bulk CLI operation | 715.9 ms | 53.4 ms |
| Extra ucode processes in each run | 132 | 3 |

Both versions returned 64 successful results with final progress
`completed=64 total=64 failed=0`. These elapsed times measure CLI overhead in
the fixture. Real checks also wait on the selected routes and target.

## Regression evidence

```sh
python3 -m unittest discover -s tests/backend -p test_parallel_latency.py -v
bash tests/diagnostics_status.sh
bash tests/ui_runtime_job.sh
```

RED showed a per-tag encoding subprocess and an HTTP 503 metadata response
that still launched delay requests and reported success. GREEN checks the
encoded UTF-8 tags received by the controller, coalesced progress, exact
terminal counts for success and failure, and the four-transfer limit.
Successful JSON still requires a valid delay. Ordinary probes still use
`/proxies/<tag>/delay` and URLTest groups use `/group/<tag>/delay`.
