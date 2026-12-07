"""Unit tests for the relay's claim rate limiting (relay/server.py).

The server module needs Postgres and FastAPI at import time, so these tests
lift just the rate-limit section out of server.py's source and run it with
stand-ins — the code under test is the shipped code, unmodified.

    python -m unittest relay/test_claim_limits.py
"""

import ipaddress
import os
import pathlib
import threading
import time
import types
import unittest
from collections import OrderedDict

SRC = pathlib.Path(__file__).with_name("server.py").read_text(encoding="utf-8")
START = "# Claim-bearing creates are rate-limited"
END = "def _claim_age_seconds"


def load(env: dict) -> dict:
    section = SRC[SRC.index(START) : SRC.index(END)]
    old = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        ns: dict = {"ipaddress": ipaddress, "os": os, "time": time, "threading": threading, "OrderedDict": OrderedDict, "Request": object}
        exec(compile(section, "server.py:claim-limits", "exec"), ns)
        return ns
    finally:
        for k, v in old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def request(peer: str, xff: str = "", **headers: str) -> types.SimpleNamespace:
    h = {"x-forwarded-for": xff} if xff else {}
    h.update(headers)
    return types.SimpleNamespace(client=types.SimpleNamespace(host=peer), headers=h)


class ClaimClientKey(unittest.TestCase):
    def test_direct_peer_is_the_key_and_headers_are_ignored(self):
        ns = load({"TRUSTED_PROXIES": ""})
        r = request("203.0.113.5", xff="198.51.100.9", authorization="Bearer shared", **{"x-cardmirror-routing": "r1"})
        self.assertEqual(ns["_claim_client_key"](r), "203.0.113.5")

    def test_forwarded_for_is_read_only_behind_a_trusted_proxy(self):
        ns = load({"TRUSTED_PROXIES": "10.0.0.1, 10.0.0.2"})
        # The first untrusted hop from the right; a spoofed left-most entry is ignored.
        r = request("10.0.0.1", xff="6.6.6.6, 198.51.100.9, 10.0.0.2")
        self.assertEqual(ns["_claim_client_key"](r), "198.51.100.9")
        # An untrusted peer's X-Forwarded-For is never believed.
        self.assertEqual(ns["_claim_client_key"](request("203.0.113.5", xff="1.2.3.4")), "203.0.113.5")


class ClaimRateLimit(unittest.TestCase):
    def test_per_address_limit(self):
        ns = load({"CLAIM_RATE_PER_MINUTE": "3", "CLAIM_GLOBAL_RATE_PER_MINUTE": "1000"})
        ok = [ns["_claim_rate_ok"]("a") for _ in range(5)]
        self.assertEqual(ok, [True, True, True, False, False])
        self.assertTrue(ns["_claim_rate_ok"]("b"), "another address has its own budget")

    def test_global_limit_caps_rotation_across_addresses(self):
        ns = load({"CLAIM_RATE_PER_MINUTE": "100", "CLAIM_GLOBAL_RATE_PER_MINUTE": "5"})
        ok = [ns["_claim_rate_ok"](f"addr-{i}") for i in range(8)]
        self.assertEqual(ok.count(True), 5)

    def test_tracked_addresses_are_capped(self):
        ns = load({"CLAIM_RATE_PER_MINUTE": "5", "CLAIM_GLOBAL_RATE_PER_MINUTE": "1000000"})
        ns["CLAIM_RATE_MAX_KEYS"] = 50
        for i in range(500):
            ns["_claim_rate_ok"](f"k{i}")
        self.assertLessEqual(len(ns["_claim_rate"]), 50)
        self.assertIn("k499", ns["_claim_rate"], "the newest address is kept")

    def test_lookup_of_a_live_claim_is_answered_while_the_global_cap_is_exhausted(self):
        ns = load({"CLAIM_RATE_PER_MINUTE": "100", "CLAIM_GLOBAL_RATE_PER_MINUTE": "3"})
        for i in range(3):
            self.assertEqual(ns["_claim_decision"](False, f"flood-{i}"), "create")
        self.assertEqual(ns["_claim_decision"](False, "flood-x"), "limited", "new claims are capped")
        self.assertEqual(ns["_claim_decision"](True, "partner"), "existing", "a partner still finds the room")

    def test_ipv6_clients_share_a_budget_per_64(self):
        ns = load({"TRUSTED_PROXIES": "", "CLAIM_RATE_PER_MINUTE": "2", "CLAIM_GLOBAL_RATE_PER_MINUTE": "1000"})
        key = ns["_claim_client_key"]
        a = key(request("2001:db8:1:2::1"))
        b = key(request("2001:db8:1:2:ffff::9"))
        self.assertEqual(a, b)
        self.assertNotEqual(a, key(request("2001:db8:1:3::1")))
        self.assertEqual(key(request("203.0.113.5")), "203.0.113.5")
        self.assertTrue(ns["_claim_rate_ok"](a))
        self.assertTrue(ns["_claim_rate_ok"](b))
        self.assertFalse(ns["_claim_rate_ok"](key(request("2001:db8:1:2::77"))))


if __name__ == "__main__":
    unittest.main()
