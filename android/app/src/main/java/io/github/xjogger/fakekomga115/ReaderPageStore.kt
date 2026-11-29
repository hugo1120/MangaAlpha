package io.github.xjogger.fakekomga115

import android.graphics.BitmapFactory
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import tachiyomi.decoder.ImageDecoder
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files

/** A temporary LRU owned by one reader window. Every fetch stays scoped to its authenticated API. */
internal class ReaderPageStore(cacheDir: File, private val api: ReaderApi) {
    private val directory = Files.createTempDirectory(cacheDir.toPath(), "reader-pages-").toFile()
    private data class Cached(val file: File, val bytes: Long)

    private val files = LinkedHashMap<Pair<String, Int>, Cached>(16, 0.75f, true)
    private val fetches = Semaphore(3)
    private var bytes = 0L
    private var closed = false

    init {
        if (pruneOldDirectories.compareAndSet(false, true)) {
            cacheDir.listFiles { file -> file.name.startsWith("reader-pages-") }
                ?.filter { it != directory }?.forEach { it.deleteRecursively() }
        }
    }

    suspend fun open(book: ReaderBook, page: ReaderPage): InputStream {
        var opened: InputStream? = null
        try {
            return withPageStream(book, page) { it.also { stream -> opened = stream } }
        } catch (error: Throwable) {
            runCatching { opened?.close() }
            throw error
        }
    }

    suspend fun prefetch(book: ReaderBook, page: ReaderPage) {
        read(book, page) { }
    }

    suspend fun size(book: ReaderBook, page: ReaderPage): PageSize = page.inspectLock.withLock {
        page.size?.let { return it }
        val size = read(book, page) { stream ->
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeStream(stream, null, options)
            if (options.outWidth > 0 && options.outHeight > 0) PageSize(options.outWidth, options.outHeight) else null
        } ?: read(book, page) { stream ->
            val decoder = ImageDecoder.newInstance(stream) ?: throw IOException("Unsupported image")
            try {
                if (decoder.width <= 0 || decoder.height <= 0) throw IOException("Invalid image dimensions")
                PageSize(decoder.width, decoder.height)
            } finally {
                decoder.recycle()
            }
        }
        return size.also { page.size = it }
    }

    suspend fun <T> read(book: ReaderBook, page: ReaderPage, consume: (InputStream) -> T): T =
        withPageStream(book, page) { stream -> stream.use(consume) }

    private suspend fun <T> withPageStream(book: ReaderBook, page: ReaderPage, consume: (InputStream) -> T): T =
        withContext(Dispatchers.IO) {
            page.downloadLock.withLock {
                val key = book.id to page.number
                val cached = synchronized(files) {
                    checkOpen()
                    files[key]?.let { entry ->
                        try {
                            entry.file.inputStream()
                        } catch (_: FileNotFoundException) {
                            bytes -= entry.bytes
                            files.remove(key)
                            null
                        }
                    }
                }
                if (cached != null) return@withLock consume(cached)

                // Start transfers only when a slot is available. Visible loads and speculative
                // requests for the same page share a single file.
                fetches.withPermit {
                    val temporary = synchronized(files) {
                        checkOpen()
                        File.createTempFile("page-", ".part", directory)
                    }
                    try {
                        api.image(book.id, page.number) { input, length ->
                            if (length > MAX_PAGE_BYTES) throw IOException("Page exceeds cache limit")
                            temporary.outputStream().buffered().use { output ->
                                val buffer = ByteArray(32 * 1024)
                                var total = 0L
                                while (true) {
                                    val count = input.read(buffer)
                                    if (count == -1) break
                                    total += count
                                    if (total > MAX_PAGE_BYTES) throw IOException("Page exceeds cache limit")
                                    output.write(buffer, 0, count)
                                }
                                if (total == 0L) throw IOException("Empty page")
                            }
                        }
                        val stream = synchronized(files) {
                            checkOpen()
                            val input = temporary.inputStream()
                            val entry = Cached(temporary, temporary.length())
                            files.put(key, entry)?.let { previous ->
                                bytes -= previous.bytes
                                previous.file.delete()
                            }
                            bytes += entry.bytes
                            trim()
                            input
                        }
                        consume(stream)
                    } finally {
                        synchronized(files) {
                            if (files[key]?.file != temporary) temporary.delete()
                        }
                    }
                }
            }
        }

    private fun checkOpen() {
        if (closed) throw CancellationException("Reader closed")
        if (!api.session.current()) throw ReaderHttpError(409, "USER_CONTEXT_MISMATCH")
    }

    private fun trim() {
        val iterator = files.values.iterator()
        while (bytes > MAX_CACHE_BYTES && iterator.hasNext()) {
            val entry = iterator.next()
            bytes -= entry.bytes
            entry.file.delete()
            iterator.remove()
        }
    }

    fun close() {
        synchronized(files) {
            closed = true
            files.clear()
            directory.deleteRecursively()
        }
    }

    companion object {
        private const val MAX_PAGE_BYTES = 96L * 1024 * 1024
        private const val MAX_CACHE_BYTES = 192L * 1024 * 1024
        private val pruneOldDirectories = java.util.concurrent.atomic.AtomicBoolean()
    }
}
