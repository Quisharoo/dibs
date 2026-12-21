import unittest

import runner_watchdog as watchdog


class Plan(unittest.TestCase):
    def runners(self, **status):
        return [dict(name=name, status=value) for name, value in status.items()]

    def test_first_sighting_starts_the_clock(self):
        state, restart = watchdog.plan(self.runners(a="offline", b="online"), {}, 1000)
        self.assertEqual((state, restart), ({"a": 1000}, []))

    def test_offline_past_limit_restarts_once_then_waits_a_full_limit(self):
        state, restart = watchdog.plan(self.runners(a="offline"), {"a": 0}, watchdog.LIMIT)
        self.assertEqual((state, restart), ({"a": watchdog.LIMIT}, ["a"]))
        _, again = watchdog.plan(self.runners(a="offline"), state, watchdog.LIMIT + 300)
        self.assertEqual(again, [])

    def test_runner_back_online_is_forgotten(self):
        state, restart = watchdog.plan(self.runners(a="online"), {"a": 0}, 5000)
        self.assertEqual((state, restart), ({}, []))


if __name__ == "__main__":
    unittest.main()
