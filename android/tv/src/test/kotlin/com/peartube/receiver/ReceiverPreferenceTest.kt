package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class ReceiverPreferenceTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val installed = 1_700_000_000_000L

    // Change the package metadata, not the preference store. Each read comes from a new context.
    private fun launch(updated: Long): Context {
        val packages = app.packageManager
        val info = packages.getPackageInfo(app.packageName, 0)
        info.firstInstallTime = installed
        info.lastUpdateTime = updated
        shadowOf(packages).installPackage(info)
        return app.createPackageContext(app.packageName, 0)
    }

    @Test
    fun onlyAnUpdateDefaultsToReceivingInTheBackground() {
        assertFalse(ReceiverPreference.initialValue(installed, installed))
        assertTrue(ReceiverPreference.initialValue(installed, installed + 1))
    }

    @Test
    fun firstLaunchOffSurvivesAnUpdateEvenWithoutOpeningSettings() {
        assertFalse(ReceiverPreference.read(launch(installed)))
        assertFalse(ReceiverPreference.read(launch(installed + 1)))
    }

    @Test
    fun upgradeDecisionIsSavedEvenIfInstallDatesLaterMatch() {
        assertTrue(ReceiverPreference.read(launch(installed + 1)))
        assertTrue(ReceiverPreference.read(launch(installed)))
    }

    @Test
    fun explicitChoicesOverrideBothDefaultsAcrossLaunches() {
        ReceiverPreference.write(launch(installed), true)
        assertTrue(ReceiverPreference.read(launch(installed)))
        ReceiverPreference.write(app, false)
        assertFalse(ReceiverPreference.read(launch(installed + 1)))
        ReceiverPreference.write(app, true)
        assertTrue(ReceiverPreference.read(launch(installed + 2)))
    }
}
