#!/usr/bin/env python3
"""Exercise license collection with in-memory archives; no network, Cargo or downloaded code."""
import hashlib
import io
from pathlib import Path
import tarfile
import tempfile
import unittest

import licenses


class LicenseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.original = licenses.HERE, licenses.LOCK_SHA256, licenses.fetch
        licenses.HERE = self.root
        self.cache = self.root / "cache"

    def tearDown(self):
        licenses.HERE, licenses.LOCK_SHA256, licenses.fetch = self.original
        self.temp.cleanup()

    def fixture(self, with_license=True, tamper=False):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w:gz") as tar:
            files = {"Cargo.toml": 'license = "MIT"\n'}
            if with_license:
                files["LICENSE"] = "Copyright (c) Example contributors\nMIT license text\n"
            for name, text in files.items():
                data = text.encode()
                member = tarfile.TarInfo("example-1.0.0/" + name)
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
        archive = stream.getvalue()
        checksum = hashlib.sha256(archive).hexdigest()
        lock = ('[[package]]\nname = "example"\nversion = "1.0.0"\n'
                'source = "registry+https://github.com/rust-lang/crates.io-index"\n'
                'checksum = "' + checksum + '"\n').encode()
        licenses.LOCK_SHA256 = hashlib.sha256(lock).hexdigest()
        responses = {licenses.BASE + "Cargo.lock": lock,
                     licenses.BASE + "THIRD_PARTY_NOTICES.md": b"Upstream attribution\n",
                     "https://static.crates.io/crates/example/example-1.0.0.crate": b"wrong bytes" if tamper else archive}
        licenses.fetch = lambda url: responses[url]
        return checksum

    def test_checksum_verified_text_and_offline_regeneration(self):
        checksum = self.fixture()
        licenses.generate(self.cache, True)
        result = self.root / "THIRD_PARTY-cua-driver.txt"
        before = result.read_bytes()
        self.assertIn(checksum.encode(), before)
        self.assertIn(b"Copyright (c) Example contributors", before)
        self.assertIn(b"Upstream attribution", before)
        licenses.fetch = lambda url: self.fail("offline regeneration tried the network: " + url)
        licenses.generate(self.cache, False)
        self.assertEqual(before, result.read_bytes())

    def test_changed_archive_is_refused_before_reading_its_contents(self):
        self.fixture(tamper=True)
        with self.assertRaisesRegex(ValueError, "archive checksum mismatch"):
            licenses.generate(self.cache, True)
        self.assertFalse((self.root / "THIRD_PARTY-cua-driver.txt").exists())

    def test_missing_text_is_an_error_rather_than_a_claim_of_complete_notices(self):
        self.fixture(with_license=False)
        with self.assertRaisesRegex(ValueError, "license texts absent"):
            licenses.generate(self.cache, True)

    def test_changed_lockfile_cannot_silently_change_the_inventory(self):
        self.fixture()
        licenses.generate(self.cache, True)
        (self.cache / "Cargo.lock").write_text("changed")
        with self.assertRaisesRegex(ValueError, "Cargo.lock does not match"):
            licenses.generate(self.cache, False)


if __name__ == "__main__":
    unittest.main()
