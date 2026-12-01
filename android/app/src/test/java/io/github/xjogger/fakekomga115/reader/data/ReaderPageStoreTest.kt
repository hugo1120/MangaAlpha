package io.github.xjogger.fakekomga115.reader.data

import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ReaderPageStoreTest {
    @get:Rule val temporary = TemporaryFolder()
    private val book = ReaderBook("book", "series", "Volume", "1", 1)

    @Test
    fun visibleRequestsPassActiveAndQueuedBackgroundRequests() {
        runBlocking {
            val backgroundStarted = Channel<Int>(Channel.UNLIMITED)
            val releaseBackground = CompletableDeferred<Unit>()
            val pages = (1..2).map { ReaderPage(it, null) }
            val store = ReaderPageStore(temporary.root, { true }) { _, number, background, transfer ->
                if (background) {
                    backgroundStarted.send(number)
                    releaseBackground.await()
                }
                transfer(byteArrayOf(number.toByte()).inputStream(), 1)
            }
            try {
                val first = launch { store.prefetch(book, pages[0]) }
                assertEquals(1, withTimeout(5_000) { backgroundStarted.receive() })
                val queued = launch { store.prefetch(book, pages[1]) }

                // Visible reads must be independent even for the same page as a background request.
                for (page in pages) {
                    assertEquals(page.number, withTimeout(5_000) { store.open(book, page).use { it.read() } })
                }
                assertTrue(first.isActive)
                first.cancelAndJoin()
                queued.join()
            } finally {
                releaseBackground.complete(Unit)
                store.close()
            }
        }
    }

    @Test
    fun activeDecodesDoNotHoldDownloadPermits() {
        runBlocking {
            val fetchStarted = Channel<Int>(Channel.UNLIMITED)
            val decoding = CountDownLatch(2)
            val unblock = CountDownLatch(1)
            val store = ReaderPageStore(temporary.root, { true }) { _, number, _, transfer ->
                transfer(byteArrayOf(number.toByte()).inputStream(), 1)
                fetchStarted.send(number)
            }
            try {
                val reads = (1..3).map { number ->
                    async {
                        store.read(book, ReaderPage(number, null)) {
                            decoding.countDown()
                            check(unblock.await(5, TimeUnit.SECONDS))
                            it.read()
                        }
                    }
                }
                withTimeout(5_000) { repeat(3) { fetchStarted.receive() } }
                val decodesStarted = withContext(Dispatchers.IO) { decoding.await(5, TimeUnit.SECONDS) }
                assertTrue(decodesStarted)
                assertEquals(4, withTimeout(5_000) {
                    store.open(book, ReaderPage(4, null)).use { it.read() }
                })
                unblock.countDown()
                assertEquals(listOf(1, 2, 3), reads.map { it.await() })
            } finally {
                unblock.countDown()
                store.close()
            }
        }
    }

    @Test
    fun rejectsMismatchedContentLengthAndEvictsFileAndDimensionsOnRetry() {
        runBlocking {
            var transfers = 0
            val page = ReaderPage(1, PageSize(10, 20)).apply { croppedSize = PageSize(8, 18) }
            val store = ReaderPageStore(temporary.root, { true }) { _, _, _, transfer ->
                when (++transfers) {
                    1 -> transfer(byteArrayOf(1).inputStream(), 2)
                    2 -> transfer(byteArrayOf(2).inputStream(), 0)
                    3 -> transfer(byteArrayOf(3).inputStream(), -1)
                    else -> transfer(byteArrayOf(4).inputStream(), 1)
                }
            }
            try {
                repeat(2) {
                    val failure = runCatching { store.open(book, page).close() }.exceptionOrNull()
                    assertTrue(failure is IOException)
                }
                assertEquals(3, store.open(book, page).use { it.read() })
                val adjacent = ReaderPage(2, null)
                assertEquals(4, store.open(book, adjacent).use { it.read() })
                assertEquals(3, store.open(book, page).use { it.read() })
                assertEquals(4, transfers)

                store.evict(book, page)
                assertNull(page.size)
                assertNull(page.croppedSize)
                assertEquals(4, store.open(book, page).use { it.read() })
                assertEquals(5, transfers)
            } finally {
                store.close()
            }
        }
    }
}
