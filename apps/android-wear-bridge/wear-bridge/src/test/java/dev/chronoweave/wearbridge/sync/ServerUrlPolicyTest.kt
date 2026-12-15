package dev.chronoweave.wearbridge.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

class ServerUrlPolicyTest {

    private fun rejects(url: String) {
        try {
            ServerUrlPolicy.normalize(url)
            fail("expected rejection of $url")
        } catch (expected: IllegalArgumentException) {
        }
    }

    @Test
    fun normalizes_https_urls() {
        assertEquals("https://tracker.example.org", ServerUrlPolicy.normalize(" https://Tracker.Example.org/ "))
        assertEquals("https://example.org:8443/chrono", ServerUrlPolicy.normalize("https://example.org:8443/chrono/"))
    }

    @Test
    fun allows_http_only_on_private_networks() {
        assertEquals("http://192.168.1.20:8080", ServerUrlPolicy.normalize("http://192.168.1.20:8080"))
        assertEquals("http://10.0.2.2:3000", ServerUrlPolicy.normalize("http://10.0.2.2:3000"))
        assertEquals("http://nas.local", ServerUrlPolicy.normalize("http://nas.local"))
        assertEquals("http://[fd00::1]:8080", ServerUrlPolicy.normalize("http://[fd00::1]:8080"))
        rejects("http://tracker.example.org")
        rejects("http://8.8.8.8")
        rejects("http://172.32.0.1")
    }

    @Test
    fun rejects_malformed_or_dangerous_urls() {
        rejects("tracker.example.org")
        rejects("ftp://example.org")
        rejects("https://user:pass@example.org")
        rejects("https://example.org/?token=abc")
        rejects("https://example.org/#frag")
    }
}
