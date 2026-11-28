"""Exercise list downloads and the selected service proxy with loopback fixtures."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import threading
import unittest


LIB = Path(__file__).resolve().parents[2] / "forkop/files/usr/lib"
PAYLOAD = b"192.0.2.0/24\n"


class DownloadServer(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.server.requests.append(("GET", self.path))
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/list")
            self.end_headers()
        elif self.path == "/list":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(PAYLOAD)
        elif self.path.startswith("/private/domains."):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"example.org\n")
        elif self.path.startswith("/private/rules.json"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(
                b'{"version":3,"rules":[{"domain_suffix":["example.org"]}]}'
            )
        elif self.path == "/incomplete" and self.server.requests.count(("GET", self.path)) == 1:
            self.send_response(200)
            self.send_header("Content-Length", str(len(PAYLOAD) + 1))
            self.end_headers()
            self.wfile.write(PAYLOAD)
        elif self.path == "/incomplete":
            self.send_response(304)
            self.end_headers()
        elif self.path == "/redirect-no-location":
            self.send_response(302)
            self.end_headers()
            self.wfile.write(b"redirect response without a list")
        else:
            self.send_error(503)

    def do_CONNECT(self):
        self.server.requests.append(("CONNECT", self.path))
        self.send_response(200, "Connection Established")
        self.end_headers()
        with self.server.tls.wrap_socket(self.connection, server_side=True) as tunnel:
            with tunnel.makefile("rb") as request:
                self.server.requests.append(("TLS", request.readline().strip()))
                while request.readline() not in (b"\r\n", b"\n", b""):
                    pass
            tunnel.sendall(
                b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                + str(len(PAYLOAD)).encode() + b"\r\n\r\n" + PAYLOAD
            )


class RemoteListDownloadTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        source = (LIB / "components/updates.uc").read_text()
        # Call the real helper without starting the scheduler or touching router state.
        definitions, _ = source.rsplit('\nlet mode = ARGV[0] || "";', 1)
        self.driver = self.directory / "download.uc"
        self.driver.write_text(
            definitions
            + """
if (ARGV[3] == "domains")
    exit(import_domains_from_remote_domain_lists({
        ".name": "test_domains", remote_domain_lists: [ ARGV[0] ]
    }, {}) ? 0 : 1);
if (ARGV[3] == "subnets")
    exit(import_subnets_from_remote_json_file(ARGV[0], {
        ".name": "test_subnets"
    }, {}) ? 0 : 1);
exit(download_to_file(ARGV[0], ARGV[1], ARGV[2]) ? 0 : 1);
"""
        )
        self.download = self.directory / "list with spaces"
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), DownloadServer)
        self.server.requests = []
        worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.target = f"127.0.0.1:{self.server.server_port}"

    def run_download(self, url, proxy="", mode="", **env):
        return subprocess.run(
            ["ucode", "-L", str(LIB), str(self.driver), url, str(self.download), proxy, mode],
            env={**os.environ, "FORKOP_LIB": str(LIB), **env},
            capture_output=True,
            text=True,
            timeout=18,
        )

    def test_https_uses_selected_proxy_even_when_environment_bypasses_it(self):
        cert = self.directory / "cert.pem"
        key = self.directory / "key.pem"
        subprocess.run(
            [
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                "-days", "1", "-keyout", str(key), "-out", str(cert),
            ],
            check=True,
            capture_output=True,
        )
        self.server.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.server.tls.load_cert_chain(cert, key)
        # The origin port stays reserved but does not accept direct connections.
        with socket.socket() as origin:
            origin.bind(("127.0.0.1", 0))
            target = f"127.0.0.1:{origin.getsockname()[1]}"
            result = self.run_download(
                f"https://{target}/list", self.target,
                CURL_CA_BUNDLE=str(cert), no_proxy="127.0.0.1", NO_PROXY="127.0.0.1",
            )
        self.assertEqual(
            result.returncode, 0, f"HTTPS download through configured proxy failed: {result.stderr}"
        )
        self.assertEqual(self.server.requests, [("CONNECT", target), ("TLS", b"GET /list HTTP/1.1")])
        self.assertEqual(self.download.read_bytes(), PAYLOAD)

    def test_direct_http_follows_redirects_without_ambient_proxy(self):
        result = self.run_download(
            f"http://{self.target}/redirect", http_proxy="http://127.0.0.1:1",
            no_proxy="", NO_PROXY="",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.requests, [("GET", "/redirect"), ("GET", "/list")])
        self.assertEqual(self.download.read_bytes(), PAYLOAD)

    def test_attempt_has_connect_and_total_deadlines(self):
        bin_dir = self.directory / "bin"
        bin_dir.mkdir()
        curl = bin_dir / "curl"
        curl.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$CURL_ARGS"\nprintf 200\n')
        curl.chmod(0o755)
        trace = self.directory / "curl.args"

        result = self.run_download(
            f"http://{self.target}/list", CURL_ARGS=str(trace),
            PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(trace.is_file(), "downloader did not use the bounded curl transport")
        args = trace.read_text().splitlines()
        for option, seconds in [("--connect-timeout", "10"), ("--max-time", "30")]:
            self.assertIn(option, args)
            self.assertEqual(args[args.index(option) + 1], seconds)

    def test_http_failure_is_retried_only_three_times(self):
        result = self.run_download(f"http://{self.target}/unavailable")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.server.requests, [("GET", "/unavailable")] * 3)

    def run_with_log_capture(self, path, mode=""):
        bin_dir = self.directory / "bin"
        bin_dir.mkdir()
        logger = bin_dir / "logger"
        logger.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$LIST_LOG"\n')
        logger.chmod(0o755)
        log = self.directory / "list.log"
        url = f"http://list-user:list-password@{self.target}{path}#private-fragment"
        uci_dir = self.directory / "uci"
        uci_dir.mkdir()
        (uci_dir / "forkop").write_text(
            "config section 'test_subnets'\n"
            "  option action 'bypass'\n"
            "  list rule_set_with_subnets '/tmp/fixture-rules.json'\n"
        )
        result = self.run_download(
            url,
            mode=mode,
            LIST_LOG=str(log),
            PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
            TMP_RULESET_FOLDER=str(self.directory / "rulesets"),
            FORKOP_UCI_CONFIG_DIR=str(uci_dir),
        )
        return result, log.read_text()

    def assert_log_hides_url_credentials(self, log):
        private_values = (
            "list-user", "list-password", "private/", "extension-secret",
            "token=", "query-secret", "private-fragment",
        )
        for private_value in private_values:
            self.assertNotIn(private_value, log)
        self.assertIn(f"http://{self.target}", log)

    def test_failed_list_download_logs_only_the_endpoint_on_all_retries(self):
        path = "/private/unavailable?token=query-secret"
        result, log = self.run_with_log_capture(path)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.server.requests, [("GET", path)] * 3)
        self.assert_log_hides_url_credentials(log)
        for attempt in range(1, 4):
            self.assertIn(f"Attempt {attempt}/3", log)

    def test_successful_domain_import_logs_only_the_endpoint(self):
        path = "/private/domains.extension-secret?token=query-secret"
        result, log = self.run_with_log_capture(path, mode="domains")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.requests, [("GET", path)])
        self.assert_log_hides_url_credentials(log)
        self.assertIn("Import domains from a remote plain-text list", log)

    def test_nft_warning_for_remote_subnets_logs_only_the_endpoint(self):
        path = "/private/rules.json?token=query-secret"
        result, log = self.run_with_log_capture(path, mode="subnets")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.requests, [("GET", path)])
        self.assert_log_hides_url_credentials(log)
        self.assertIn(
            f"Remote JSON rule set http://{self.target} has no ip_cidr entries",
            log,
        )

    def test_not_modified_does_not_promote_a_previous_partial_body(self):
        result = self.run_download(f"http://{self.target}/incomplete")
        self.assertEqual(result.returncode, 1, "accepted a partial list after HTTP 304")
        self.assertEqual(self.server.requests, [("GET", "/incomplete")] * 3)
        self.assertEqual(self.download.stat().st_size, 0)

    def test_incomplete_redirect_does_not_promote_its_body(self):
        result = self.run_download(f"http://{self.target}/redirect-no-location")
        self.assertEqual(result.returncode, 1, "accepted a redirect body as a list")
        self.assertEqual(self.server.requests, [("GET", "/redirect-no-location")] * 3)
        self.assertEqual(self.download.stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
