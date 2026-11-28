# Preserve DNS when preflight rejects a reload

A reload can fail before changing the active runtime. The public CLI previously
restored the original dnsmasq settings after every failed reload. That detached
DNS forwarding from a healthy sing-box when validation rejected the candidate,
a transaction could not proceed, or the transaction restored the previous
configuration and service after activation failed.

The lifecycle now acknowledges a known preflight rejection or a transaction
that reports completed restoration of the previous configuration and service.
The sing-box process, listener ports and routing state must also pass the
runtime check. The acknowledgment contains the original failure status and uses a
private temporary directory created for that invocation. The public CLI
compares it with the child status before deciding whether to restore DNS.
An absent or mismatched acknowledgment leaves DNS recovery active.

## Regression evidence

Run with the project's pinned ucode and its fs and UCI modules:

```sh
sh tests/cli_reload_dns_preservation.sh
bash tests/cli_entrypoint.sh
sh tests/maintenance_lifecycle.sh
```

The regression fixture runs the real CLI, lifecycle, validator, Next preflight,
and DNS code. It uses temporary files for UCI, checkpoints, subscription data,
and the FakeIP cache, with simulated hardware and service boundaries.

- RED on main at `7ca3bd6`. Invalid runtime DNS, a busy Next lock, a missing
  checkpoint, and an invalid native candidate each detached the running core
  from dnsmasq and restarted dnsmasq.
- GREEN with the fix. All four rejections return their original failure status
  and preserve the live DNS settings, subscription data, and FakeIP cache.
  An invalid native candidate still restores the previous configuration.
- A second RED reproduced detached DNS even after the actual Next transaction
  successfully restored the previous configuration and activation. GREEN
  preserves DNS after confirmed restoration with a healthy runtime. A pending
  rollback or a runtime check failure still triggers the DNS fallback.
- The fixture also confirmed DNS recovery for a stopped runtime, a broken Next
  dispatcher, missing and broken lifecycle modules, a failed first DNS restart
  during cleanup, a mismatched acknowledgment, and a crash after stopping the
  core. The CLI and maintenance lifecycle suites passed in the same isolated
  environment, as did standard and strict ucode compilation of the changed
  runtime files.
