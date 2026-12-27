package io.github.skyarse.wuwamapsync

import android.os.Looper
import android.view.View
import android.view.ViewGroup
import androidx.core.view.children
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ActivityTest {
    private fun View.findMap(): MapView? = when (this) {
        is MapView -> this
        is ViewGroup -> children.firstNotNullOfOrNull { it.findMap() }
        else -> null
    }

    @Test fun startupAndRotation() {
        Robolectric.buildActivity(MainActivity::class.java).use { controller ->
            controller.setup()
            repeat(2) {
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(200))
                val map = requireNotNull(controller.get().window.decorView.findMap())
                assertFalse(map.settings.allowFileAccess)
                assertFalse(map.settings.allowContentAccess)
                assertTrue(map.settings.domStorageEnabled)
                if (it == 0) controller.recreate()
            }
        }
    }

    @Test fun reloadAndHostBoundaries() {
        assertFalse(idle(9000, 1000, true))
        assertFalse(idle(8999, 1000, false))
        assertTrue(idle(9000, 1000, false))
        assertTrue(blocked("ads.doubleclick.net"))
        assertFalse(blocked("notdoubleclick.net"))
    }
}
