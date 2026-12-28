package com.autodrops.android.engine

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ActiveNetworkTrackerTest {
    @Test
    fun staysOnlineDuringMultiNetworkHandoffAndUsesLiveFallback() {
        val tracker = ActiveNetworkTracker<String>()

        // Initial transition from empty -> wifi reports recovery
        assertTrue(tracker.onAvailable("wifi"))
        assertFalse(tracker.onAvailable("lte"))
        assertTrue(tracker.isOnline { false })

        // Secondary interface drop must NOT flip offline
        assertFalse(tracker.onLost("lte"))
        assertTrue(tracker.hasTracked())
        assertTrue(tracker.isOnline { false })

        // Last tracked interface lost, but live ConnectivityManager still reports internet
        assertTrue(tracker.onLost("wifi"))
        assertFalse(tracker.hasTracked())
        assertTrue(tracker.isOnline { true })

        // Both tracked set empty and live check false -> offline
        assertFalse(tracker.isOnline { false })

        // Live check recovers -> online again without waiting for callback
        assertTrue(tracker.isOnline { true })
    }
}
