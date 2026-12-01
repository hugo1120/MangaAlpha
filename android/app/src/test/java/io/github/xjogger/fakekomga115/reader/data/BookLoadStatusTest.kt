package io.github.xjogger.fakekomga115.reader.data

import java.io.ByteArrayInputStream
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class BookLoadStatusTest {
    @Test
    fun parsesServerFieldsAndDisplaysBytesAndProvider() {
        val status = BookLoadStatus(JSONObject("""
            {
                "active":true, "bookId":"book", "stage":"downloading", "provider":"webdav",
                "message":"", "pageNumber":4, "bytesLoaded":524288, "bytesTotal":1048576,
                "pagesFound":6, "elapsedMs":2900
            }
        """.trimIndent()))
        assertEquals(BookLoadStatus(true, "book", "downloading", "", "webdav", 4, 524288, 1048576, 6, 2900), status)
        val display = loadProgressDisplay("正在打开漫画…", status, 1100)
        assertEquals("WebDAV 串流", display.provider)
        assertEquals("正在从网络源拉取数据分块…", display.message)
        assertEquals(.5f, display.fraction)
        assertEquals("50% · 512.0 KiB / 1.0 MiB", display.bytes)
        assertEquals("已发现 6 页 · 2 秒", display.context)
    }

    @Test
    fun idleResponsesAndMissingTotalsRemainIndeterminate() {
        val status = BookLoadStatus(JSONObject("""{"active":false,"bookId":"book","stage":"idle"}"""))
        val idle = loadProgressDisplay("正在打开漫画…", status, 800)
        assertEquals("正在打开漫画…", idle.message)
        assertNull(idle.provider)
        assertNull(idle.fraction)
        val active = status.copy(active = true, stage = "indexing", message = "正在读取索引", provider = "local", pagesFound = 8)
        assertEquals("正在读取索引", loadProgressDisplay("", active, 1000).message)
        val transfer = loadProgressDisplay("", active, 1000, PageTransfer(1024, -1))
        assertEquals("正在接收漫画页面…", transfer.message)
        assertEquals("本地归档", transfer.provider)
        assertEquals("1.0 KiB", transfer.bytes)
        assertNull(transfer.fraction)
    }

    @Test
    fun transferReportsStartAndCompletionWithoutRepeatingEof() {
        val reports = mutableListOf<PageTransfer>()
        val data = ByteArrayInputStream(ByteArray(9)).withByteProgress(9) { loaded, total ->
            reports += PageTransfer(loaded, total)
        }
        val buffer = ByteArray(3)
        repeat(5) { data.read(buffer) }
        assertEquals(listOf(PageTransfer(3, 9), PageTransfer(9, 9)), reports)
    }

    @Test
    fun pollingCancelsBeforeRevealAndDuringInFlightRequest() = runBlocking {
        val tooFast = launch { pollLoadStatus({ error("unexpected request") }) { error("unexpected progress") } }
        delay(20)
        tooFast.cancelAndJoin()

        val started = CompletableDeferred<Unit>()
        val cancelled = CompletableDeferred<Unit>()
        val updates = mutableListOf<BookLoadStatus?>()
        val job = launch {
            pollLoadStatus({
                try {
                    started.complete(Unit)
                    awaitCancellation()
                } finally {
                    cancelled.complete(Unit)
                }
            }, updates::add)
        }
        withTimeout(2000) { started.await() }
        assertEquals(listOf<BookLoadStatus?>(null), updates)
        job.cancelAndJoin()
        assertTrue(cancelled.isCompleted)
        assertEquals(1, updates.size)
    }
}
