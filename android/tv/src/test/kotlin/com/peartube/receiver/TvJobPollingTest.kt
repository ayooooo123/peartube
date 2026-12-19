package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.ExternalSaves
import com.peartube.app.Status
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvJobPollingTest {
    @Test
    fun guestCannotKeepPollingEvenWithAnOldPendingSave() = checkPolling(guest = true, pending = true)

    @Test
    fun redactionAloneDoesNotKeepPolling() = checkPolling(guest = false, pending = false)

    @Test
    fun aMemberPollsWhileSaving() = checkPolling(guest = false, pending = true)

    @Suppress("UNCHECKED_CAST")
    private fun checkPolling(guest: Boolean, pending: Boolean) {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val model = TvModel(ctx, ReceiverWorker(ctx))
        fun field(name: String) = model.javaClass.getDeclaredField(name).apply { isAccessible = true }
        try {
            (field("_status").get(model) as MutableStateFlow<Status?>).value =
                Status.from(JSONObject().put("guest", guest).put("channel", if (guest) "" else "A"))
            (field("_apiUrl").get(model) as MutableStateFlow<String?>).value = "http://127.0.0.1:1"
            (field("_firstRunState").get(model) as MutableStateFlow<TvFirstRunState>).value =
                TvFirstRunState(accountMode = if (guest) TvAccountMode.Guest else TvAccountMode.Linked)
            if (pending) {
                (field("_externalSaves").get(model) as MutableStateFlow<ExternalSaves>).value = ExternalSaves().requested("old")
            }
            // Older engines did not distinguish a guest list from a redacted list.
            model.javaClass.declaredFields.firstOrNull { it.name == "jobsRedacted" }?.apply {
                isAccessible = true
                setBoolean(model, !pending || guest)
            }
            model.javaClass.getDeclaredMethod("pollExternalSaves").apply { isAccessible = true }.invoke(model)
            assertEquals("only a member with a pending save polls", !guest && pending,
                (field("externalSavesPoll").get(model) as Job?)?.isActive == true)
        } finally {
            (field("scope").get(model) as CoroutineScope).cancel()
        }
    }
}
