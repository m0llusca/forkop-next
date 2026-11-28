"""Exercise scheduled subscription downloads across a failed runtime activation."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest


LIB = Path(__file__).resolve().parents[2] / "forkop/files/usr/lib"
PAYLOAD = (
    b"vless://11111111-1111-1111-1111-111111111111@198.51.100.11:443"
    b"?security=tls&sni=node.example.com&type=tcp#Fixture\n"
)
OLD_CONFIG = b"old runtime configuration\n"
NEW_CONFIG = b"generated subscription configuration\n"


class SubscriptionServer(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.server.downloads += 1
        if self.server.download_gate is not None:
            self.server.download_gate.wait(6)
        payload = self.server.payload
        self.send_response(200)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class SubscriptionActivationRetryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.lib = self.root / "lib"
        shutil.copytree(LIB, self.lib)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), SubscriptionServer)
        self.server.downloads = 0
        self.server.download_gate = None
        self.server.payload = PAYLOAD
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        url = f"http://127.0.0.1:{self.server.server_port}/sub"

        self.config = self.root / "config.json"
        self.config.write_bytes(OLD_CONFIG)
        self.candidate = self.root / "candidate.json"
        self.candidate.write_bytes(NEW_CONFIG)
        self.active = self.root / "active.json"
        self.active.write_bytes(OLD_CONFIG)
        self.attempts = self.root / "reload-attempts"
        self.state = self.root / "state"
        self.timestamp = self.state / "subscription-update/main.timestamp"
        uci = self.root / "uci"
        uci.mkdir()
        (uci / "forkop").write_text(
            f"config settings 'settings'\n"
            f"\toption config_path '{self.config}'\n"
            f"config section 'main'\n"
            f"\toption enabled '1'\n"
            f"\toption action 'connection'\n"
            f"\toption subscription_update_interval '2h'\n"
            f"\tlist subscription_urls '{url}'\n"
        )

        # Only replace the external router operations. Cache, scheduler, UCI,
        # filesystem locks, and the reload-needed predicate remain executable.
        for relative in (
            "server/service.uc",
            "config/validator.uc",
            "singbox/dns_failover.uc",
        ):
            (self.lib / relative).write_text("exit(0);\n")

        (self.lib / "singbox/priority.uc").write_text(
            'exit(ARGV[0] == "start-runtime" && getenv("TEST_FAIL_PRIORITY") == "1");\n'
        )
        (self.lib / "singbox/runtime.uc").write_text(
            'let fs = require("fs");\n'
            'if (ARGV[0] == "init-config") {\n'
            '    let gate = getenv("TEST_BUILD_GATE");\n'
            '    for (let i = 0; gate && !fs.stat(gate) && i < 120; i++) system("sleep 0.05");\n'
            '    exit(fs.writefile(getenv("TEST_CONFIG"), fs.readfile(getenv("TEST_CANDIDATE"))) == null);\n'
            '}\n'
            'exit(ARGV[0] != "configure-service");\n'
        )

        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        ubus = bin_dir / "ubus"
        ubus.write_text(
            "#!/bin/sh\n"
            '[ "$1 $2 $3" = "call service list" ] || exit 1\n'
            "printf '%s\\n' '{\"sing-box\":{\"instances\":{\"main\":{\"running\":true,\"pid\":4242}}}}'\n"
        )
        ubus.chmod(0o755)

        state = self.lib / "service/state.uc"
        real = state.read_text()
        reload_call = "    reload_sing_box_runtime(ARGV[1], ARGV[2], ARGV[3], ARGV[4]);"
        self.assertEqual(real.count(reload_call), 1)
        state.write_text(
            real.replace(
                reload_call,
                """{
    if (!sing_box_runtime_reload_needed(ARGV[2], ARGV[3], ARGV[4]))
        exit(0);
    let log = getenv("TEST_ATTEMPTS");
    let previous = fs.readfile(log) || "";
    fs.writefile(log, previous + ARGV[2] + " " + ARGV[3] + "\\n");
    if (previous == "" && getenv("TEST_FAIL_FIRST_RELOAD") == "1")
        exit(1);
    // Simulate procd accepting the command before replacing the process.
    if (sing_box_reload_previous_pid(ARGV[1], ARGV[2], ARGV[3]) <= 0)
        exit(0);
    let gate = getenv("TEST_ACTIVATE_GATE");
    for (let i = 0; gate && !fs.stat(gate) && i < 120; i++) system("sleep 0.05");
    exit(fs.writefile(getenv("TEST_ACTIVE"), fs.readfile(getenv("TEST_CONFIG"))) == null);
}""",
            )
        )
        self.env = dict(
            os.environ,
            FORKOP_LIB=str(self.lib),
            FORKOP_UCI_CONFIG_DIR=str(uci),
            FORKOP_RUNTIME_STATE_DIR=str(self.state),
            FORKOP_PERSISTENT_SUBSCRIPTION_CACHE_DIR=str(self.root / "persistent"),
            FORKOP_SUBSCRIPTION_UPDATE_LOCK_DIR=str(self.state / "subscription-update.lock"),
            FORKOP_RELOAD_LOCK_DIR=str(self.state / "reload.lock"),
            TMP_SING_BOX_FOLDER=str(self.root / "runtime"),
            PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
            TEST_CONFIG=str(self.config),
            TEST_CANDIDATE=str(self.candidate),
            TEST_ACTIVE=str(self.active),
            TEST_ATTEMPTS=str(self.attempts),
            TEST_FAIL_FIRST_RELOAD="1",
            TEST_FAIL_PRIORITY="0",
            no_proxy="127.0.0.1",
            NO_PROXY="127.0.0.1",
        )

    def run_update(self, mode, *args):
        return subprocess.run(
            ["ucode", "-L", str(self.lib), str(self.lib / "components/updates.uc"), mode, *args],
            env=self.env, capture_output=True, text=True, timeout=20,
        )

    def wait_for_phase(self, job_id, expected):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            status = self.run_update("subscription-update-status", job_id)
            self.assertEqual(status.returncode, 0, status.stderr)
            state = json.loads(status.stdout)
            if state.get("phase") == expected:
                return state
            time.sleep(0.05)
        self.fail(f"expected subscription phase {expected!r}, got {state.get('phase')!r}")

    def test_identical_next_download_retries_activation_after_failed_reload(self):
        first = self.run_update("subscription-update-if-due")
        self.assertEqual(first.returncode, 1, first.stderr)
        self.assertEqual(self.server.downloads, 1)
        self.assertEqual(self.config.read_bytes(), NEW_CONFIG)
        self.assertEqual(self.active.read_bytes(), OLD_CONFIG)
        self.assertTrue(self.timestamp.is_file(), "the downloaded cache should remain current")
        self.timestamp.write_text("1\n")

        second = self.run_update("subscription-update-if-due")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.server.downloads, 2)
        self.assertEqual(self.active.read_bytes(), NEW_CONFIG, "current cache was never activated")
        self.assertEqual(len(self.attempts.read_text().splitlines()), 2)

        # An unchanged refresh after successful activation must not reload again.
        third = self.run_update("subscription-update", "main")
        self.assertEqual(third.returncode, 0, third.stderr)
        self.assertEqual(self.server.downloads, 3)
        self.assertEqual(len(self.attempts.read_text().splitlines()), 2)

    def test_pending_activation_retries_before_the_next_download_is_due(self):
        first = self.run_update("subscription-update-if-due")
        self.assertEqual(first.returncode, 1, first.stderr)
        self.assertEqual(self.active.read_bytes(), OLD_CONFIG)
        timestamp = self.timestamp.read_text()

        second = self.run_update("subscription-update-if-due")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.active.read_bytes(), NEW_CONFIG)
        self.assertEqual(self.server.downloads, 1)
        self.assertEqual(self.timestamp.read_text(), timestamp)

    def test_recovery_does_not_mask_a_failed_new_download(self):
        first = self.run_update("subscription-update-if-due")
        self.assertEqual(first.returncode, 1, first.stderr)
        self.assertEqual(self.active.read_bytes(), OLD_CONFIG)
        self.server.payload = b"invalid subscription file\n"
        self.timestamp.write_text("1\n")

        second = self.run_update("subscription-update-if-due")
        self.assertEqual(self.active.read_bytes(), NEW_CONFIG)
        self.assertEqual(self.timestamp.read_text(), "1\n")
        self.assertEqual(second.returncode, 1, "latest download still failed")

    def test_pending_recovery_reloads_when_candidate_returns_to_original_hash(self):
        self.env.update(TEST_FAIL_FIRST_RELOAD="0", TEST_FAIL_PRIORITY="1")
        first = self.run_update("subscription-update-if-due")
        self.assertEqual(first.returncode, 1, first.stderr)
        self.assertEqual(self.active.read_bytes(), NEW_CONFIG)

        self.env["TEST_FAIL_PRIORITY"] = "0"
        self.server.payload = PAYLOAD.replace(b":443", b":444")
        self.candidate.write_bytes(OLD_CONFIG)
        self.timestamp.write_text("1\n")

        second = self.run_update("subscription-update-if-due")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.server.downloads, 2)
        self.assertEqual(self.config.read_bytes(), OLD_CONFIG)
        self.assertEqual(self.active.read_bytes(), OLD_CONFIG, "reload returned before the core switched from B")
        self.assertEqual(len(self.attempts.read_text().splitlines()), 2)

    def test_async_status_reports_the_operation_blocking_at_each_phase(self):
        wrapper = self.root / "bin/forkop"
        wrapper.write_text('#!/bin/sh\nexec ucode "$TEST_ENTRYPOINT" "$@"\n')
        wrapper.chmod(0o755)
        build_gate = self.root / "allow-build"
        activate_gate = self.root / "allow-activate"
        self.server.download_gate = threading.Event()
        self.addCleanup(self.server.download_gate.set)
        self.addCleanup(build_gate.touch)
        self.addCleanup(activate_gate.touch)
        lock = self.state / "reload.lock"
        lock.mkdir(parents=True)
        (lock / "pid").write_text(f"{os.getpid()}\n")
        self.addCleanup(shutil.rmtree, lock, True)
        self.env.update(
            FORKOP_BIN=str(wrapper),
            FORKOP_SUBSCRIPTION_UPDATE_JOB_DIR=str(self.state / "jobs"),
            TEST_ENTRYPOINT=str(LIB.parent / "bin/forkop"),
            TEST_FAIL_FIRST_RELOAD="0",
            TEST_BUILD_GATE=str(build_gate),
            TEST_ACTIVATE_GATE=str(activate_gate),
        )

        start = self.run_update("subscription-update-async", "main")
        self.assertEqual(start.returncode, 0, start.stderr)
        job_id = json.loads(start.stdout)["job_id"]
        self.assertTrue(self.wait_for_phase(job_id, "waiting_for_lock")["running"])
        shutil.rmtree(lock)
        self.assertTrue(self.wait_for_phase(job_id, "fetching")["running"])
        self.server.download_gate.set()
        self.assertTrue(self.wait_for_phase(job_id, "building")["running"])
        build_gate.touch()
        self.assertTrue(self.wait_for_phase(job_id, "activating")["running"])
        activate_gate.touch()
        terminal = self.wait_for_phase(job_id, "succeeded")
        self.assertFalse(terminal["running"])
        self.assertTrue(terminal["success"])
        self.assertEqual(terminal["exit_code"], 0)
