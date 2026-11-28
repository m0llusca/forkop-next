"""Verify native hashing of captured preview bytes and exact fallback behavior."""

import hashlib
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import unittest


LIB = Path(__file__).resolve().parents[2] / "forkop/files/usr/lib"
PAYLOAD = (b'{"name":"fixture"}\r\n\x00\xff\xc3\xa9' * 1024) + b"tail\x00"


class PreviewInputDigestTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.capture = self.directory / "captured.bin"
        self.capture.write_bytes(PAYLOAD)
        self.bin_dir = self.directory / "bin"
        self.bin_dir.mkdir()
        self.trace = self.directory / "native-hash-argv"

    def native_sha256sum(self, action):
        sha256sum = self.bin_dir / "sha256sum"
        sha256sum.write_text(
            '#!/bin/sh\nprintf "%s\\n" "$#" > "$HASH_TRACE"\n' + action + "\n"
        )
        sha256sum.chmod(0o755)

    def captured_digest(self):
        result = subprocess.run(
            [
                "ucode", "-L", str(LIB), "-e", """
let fs = require("fs"), preview = require("singbox.preview_basis");
preview.begin();
preview.read(ARGV[0]);
fs.writefile(ARGV[0], "file replaced after capture");
print(preview.source_records()[0].digest, "\\n");
""", str(self.capture)
            ],
            env=dict(
                os.environ,
                PATH=str(self.bin_dir) + os.pathsep + os.environ["PATH"],
                HASH_TRACE=str(self.trace),
            ),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.capture.read_bytes(), b"file replaced after capture")
        return result.stdout.strip()

    def test_large_capture_hashes_exact_original_bytes_over_native_stdin(self):
        executable = shutil.which("sha256sum")
        self.assertIsNotNone(executable, "the standard sha256sum executable is required")
        self.native_sha256sum(f'exec {shlex.quote(executable)} "$@"')
        self.assertEqual(self.captured_digest(), hashlib.sha256(PAYLOAD).hexdigest())
        self.assertTrue(self.trace.is_file(), "large capture did not use native hashing")
        self.assertEqual(self.trace.read_text().strip(), "0")

    def test_failed_native_hash_preserves_exact_interpreted_digest(self):
        self.native_sha256sum("exit 1")
        self.assertEqual(self.captured_digest(), hashlib.sha256(PAYLOAD).hexdigest())
        self.assertTrue(self.trace.is_file())
