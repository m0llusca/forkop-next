"""Diagnostic exports should hide credentials in endpoint references."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


LIB = Path(__file__).resolve().parents[2] / "forkop/files/usr/lib"


class DiagnosticEndpointTests(unittest.TestCase):
    def status(self, mode, value):
        return subprocess.run(
            ["ucode", "-L", str(LIB), str(LIB / "diagnostics/status.uc"), mode, str(value)],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def test_masked_config_hides_remote_ruleset_url(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "config.json"
            source.write_text(json.dumps({
                "route": {"rule_set": [{
                    "type": "remote",
                    "tag": "remote",
                    "url": "https://test-user:test-pass@lists.example/signed?key=synthetic-token",
                }]},
            }))
            rule = json.loads(self.status("mask-sing-box-config", source))["route"]["rule_set"][0]
        self.assertEqual(rule, {"type": "remote", "tag": "remote", "url": "MASKED"})

    def test_masked_uci_hides_scalar_list_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "forkop"
            source.write_text(
                "config section 'main'\n\toption rule_set 'https://lists.example/synthetic-token'\n"
            )
            output = self.status("forkop-config-masked", source)
        self.assertIn("option rule_set 'MASKED'", output)
        self.assertNotIn("synthetic-token", output)

    def test_dns_display_keeps_host_and_port_without_private_path(self):
        for endpoint, public in (
            ("secure.example:8443/personal-id?key=synthetic-token", "secure.example:8443/MASKED"),
            ("secure.example/dns-query?target=https://synthetic-secret.example", "secure.example/MASKED"),
            ("https://test-user:test-pass@[2001:db8::1]:8443/personal-id", "[2001:db8::1]:8443/MASKED"),
            ("https://personal-id.dns.nextdns.io/dns-query", "***********.dns.nextdns.io/MASKED"),
            ("[2001:db8::1]:853", "[2001:db8::1]:853"),
        ):
            with self.subTest(endpoint=endpoint):
                self.assertEqual(self.status("mask-dns-server", endpoint), public)

    def check_dns(self, answer):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "uci.state"
            state.write_text(
                "forkop.settings=settings\n"
                "forkop.settings.dns_type=doh\n"
                "forkop.settings.dns_server=resolver.example/private-profile\n"
                "forkop.settings.bootstrap_dns_server=bootstrap.example/bootstrap-secret\n"
            )
            dig = root / "dig"
            dig.write_text('#!/bin/sh\nprintf "%s\\n" "$FORKOP_TEST_DNS_ANSWER"\n')
            dig.chmod(0o755)
            output = subprocess.run(
                ["ucode", "-L", str(LIB), str(LIB / "diagnostics/runtime.uc"), "check-dns-available"],
                check=True,
                capture_output=True,
                text=True,
                env={
                    **os.environ,
                    "PATH": f"{root}:{os.environ['PATH']}",
                    "FORKOP_LIB": str(LIB),
                    "FORKOP_UCI_STATE_FILE": str(state),
                    "FORKOP_RUNTIME_STATE_DIR": str(root),
                    "FORKOP_TEST_DNS_ANSWER": answer,
                },
            ).stdout
        return json.loads(output)

    def test_dns_check_masks_bootstrap_endpoint(self):
        status = self.check_dns("192.0.2.42")
        self.assertEqual(status["dns_server"], "resolver.example/MASKED")
        self.assertEqual(status["bootstrap_dns_server"], "bootstrap.example/MASKED")

    def test_router_dns_needs_an_a_record_instead_of_only_a_successful_exit(self):
        status = self.check_dns(";; status: SERVFAIL")
        self.assertEqual(status["dns_on_router"], 0)
        self.assertEqual(self.check_dns("192.0.2.42")["dns_on_router"], 1)
