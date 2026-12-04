package io.github.xjogger.fakekomga115.reader.data

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Rect
import io.github.xjogger.fakekomga115.reader.model.PageActionsHelper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import tachiyomi.decoder.ImageDecoder
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import kotlin.coroutines.coroutineContext
import kotlin.math.roundToInt

internal enum class PageHalf {
    FULL, LEFT, RIGHT;

    fun region(width: Int, height: Int): Rect = when (this) {
        FULL -> Rect(0, 0, width, height)
        LEFT -> Rect(0, 0, width / 2, height)
        RIGHT -> Rect(width / 2, 0, width, height)
    }
}

internal data class ExportedPageImage(val bytes: ByteArray, val mimeType: String, val extension: String)

internal data class PageCacheKey(val bookId: String, val number: Int, val lowBw: Boolean, val original: Boolean = false)

/** A temporary LRU owned by one reader window. Every fetch stays scoped to its authenticated API. */
internal class ReaderPageStore(
    cacheDir: File,
    private val sessionCurrent: () -> Boolean,
    private val retryDelay: suspend (Long) -> Unit = { delay(it) },
    private val fetchStatus: suspend (String, Int?) -> BookLoadStatus? = { _, _ -> null },
    private val fetchPage: suspend (PageCacheKey, Boolean, (InputStream, Long) -> Unit) -> Unit,
) {
    constructor(cacheDir: File, api: ReaderApi) : this(
        cacheDir, api.session::current, fetchStatus = api::loadStatus,
        fetchPage = { key, background, transfer ->
            if (key.original) api.originalImage(key.bookId, key.number, transfer)
            else api.image(key.bookId, key.number, background, key.lowBw, transfer)
        },
    )

    suspend fun loadStatus(book: ReaderBook, page: ReaderPage): BookLoadStatus? = fetchStatus(book.id, page.number)

    @Volatile var lowBandwidth = false

    private val directory = Files.createTempDirectory(cacheDir.toPath(), "reader-pages-").toFile()
    private data class Cached(val file: File, val bytes: Long)

    private val files = LinkedHashMap<PageCacheKey, Cached>(16, 0.75f, true)
    private val visibleFetches = Semaphore(3)
    private val backgroundFetches = Semaphore(1)
    private var bytes = 0L
    private var closed = false

    init {
        PageActionsHelper.pruneSharedPages(cacheDir)
        if (pruneOldDirectories.compareAndSet(false, true)) {
            cacheDir.listFiles { file -> file.name.startsWith("reader-pages-") }
                ?.filter { it != directory }?.forEach { it.deleteRecursively() }
        }
    }

    suspend fun open(book: ReaderBook, page: ReaderPage): InputStream = openFile(book, page)

    suspend fun prefetch(book: ReaderBook, page: ReaderPage) {
        openFile(book, page, background = true).close()
    }

    suspend fun detectWebtoon(book: ReaderBook, pages: List<ReaderPage>): Boolean {
        var tallPages = 0
        for (page in pages.take(5)) {
            val ratio = try {
                probeSize(book, page)?.ratio
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                null
            } catch (_: LinkageError) {
                null
            } catch (_: OutOfMemoryError) {
                null
            }
            if (ratio != null) {
                if (ratio >= 3.5f) return true
                if (ratio >= 2.5f && ++tallPages >= 2) return true
            }
        }
        return false
    }

    private suspend fun probeSize(book: ReaderBook, page: ReaderPage): PageSize? =
        page.size ?: withPageStream(book, page, background = true, consume = ::imageBounds)

    suspend fun evict(book: ReaderBook, page: ReaderPage) {
        withContext(Dispatchers.IO) {
            page.inspectLock.withLock {
                synchronized(files) {
                    page.cacheRevision++
                    files.remove(PageCacheKey(book.id, page.number, lowBandwidth))?.let { entry ->
                        bytes -= entry.bytes
                        entry.file.delete()
                    }
                    page.transfer.value = null
                    page.size = null
                    page.splitRegions.clear()
                }
            }
        }
    }

    suspend fun size(book: ReaderBook, page: ReaderPage, background: Boolean = false): PageSize =
        page.inspectLock.withLock {
            page.size?.let { return it }
            val size = withPageStream(book, page, background = background, consume = ::imageBounds)
                ?: withPageStream(book, page, background = background) { stream ->
                    val decoder = ImageDecoder.newInstance(stream) ?: throw IOException("Unsupported image")
                    try {
                        if (decoder.width <= 0 || decoder.height <= 0) throw IOException("Invalid image dimensions")
                        PageSize(decoder.width, decoder.height)
                    } finally {
                        decoder.recycle()
                    }
                }
            size.also { page.size = it }
        }

    private fun imageBounds(stream: InputStream): PageSize? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeStream(stream, null, options)
        return if (options.outWidth > 0 && options.outHeight > 0) PageSize(options.outWidth, options.outHeight) else null
    }

    suspend fun splitRegion(book: ReaderBook, page: ReaderPage, half: PageHalf, cropBorders: Boolean): Rect =
        page.inspectLock.withLock {
            val key = half to cropBorders
            val region = page.splitRegions[key] ?: run {
                // The reader may be displaying a low-bandwidth rendition with different pixel dimensions.
                val raw = if (cropBorders) null else read(book, page, ::imageBounds)
                raw?.let { half.region(it.width, it.height) } ?: read(book, page) { stream ->
                    val decoder = ImageDecoder.newInstance(stream) ?: throw IOException("Unsupported image")
                    try {
                        pageImageRegion(decoder, half, cropBorders)
                    } finally {
                        decoder.recycle()
                    }
                }
            }.also { page.splitRegions[key] = it }
            Rect(region)
        }

    suspend fun <T> read(book: ReaderBook, page: ReaderPage, consume: (InputStream) -> T): T =
        withPageStream(book, page, consume = consume)

    suspend fun exportImage(
        book: ReaderBook,
        page: ReaderPage,
        half: PageHalf = PageHalf.FULL,
        cropBorders: Boolean = false,
        forCover: Boolean = false,
    ): ExportedPageImage = openFile(book, page, original = true).use { input ->
        withContext(visibleDecodes) { export(input, half, cropBorders, forCover) }
    }.also {
        if (!sessionCurrent()) throw ReaderHttpError(409, "USER_CONTEXT_MISMATCH")
    }

    private fun export(input: FileInputStream, half: PageHalf, cropBorders: Boolean, forCover: Boolean): ExportedPageImage {
        var stream = input.buffered()
        if (half == PageHalf.FULL && !cropBorders && (!forCover || input.channel.size() <= MAX_ORIGINAL_COVER_BYTES)) {
            val extension = imageExtension(stream)
            if (extension != null) {
                val original = stream.readBytes()
                if (!forCover || fitsCover(original)) {
                    val mimeType = if (extension == "jpg") "image/jpeg" else "image/$extension"
                    return ExportedPageImage(original, mimeType, extension)
                }
                input.channel.position(0)
                stream = input.buffered()
            }
        }
        val decoder = ImageDecoder.newInstance(stream, cropBorders && half == PageHalf.FULL) ?: throw IOException("Unsupported image")
        try {
            val region = pageImageRegion(decoder, half, cropBorders)
            if (region.isEmpty) throw IOException("Invalid page dimensions")
            val maxDimension = maxOf(region.width(), region.height())
            var sample = 1
            while (region.width().toLong() * region.height() / sample / sample > MAX_EXPORT_PIXELS ||
                (forCover && maxDimension / sample > 2 * MAX_COVER_DIMENSION)
            ) sample *= 2
            val bitmap = decoder.decode(region, sample) ?: throw IOException("Unable to decode page")
            try {
                if (forCover) return encodeCover(bitmap, region)
                val output = ByteArrayOutputStream()
                val png = bitmap.hasAlpha()
                val format = if (png) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
                if (!bitmap.compress(format, 95, output)) throw IOException("Unable to encode page")
                return ExportedPageImage(output.toByteArray(), if (png) "image/png" else "image/jpeg", if (png) "png" else "jpg")
            } finally {
                bitmap.recycle()
            }
        } finally {
            decoder.recycle()
        }
    }

    private fun imageExtension(stream: BufferedInputStream): String? {
        stream.mark(12)
        val header = ByteArray(12)
        var length = 0
        while (length < header.size) {
            val count = stream.read(header, length, header.size - length)
            if (count == -1) break
            length += count
        }
        stream.reset()
        return when {
            length >= 3 && header[0] == 0xff.toByte() && header[1] == 0xd8.toByte() &&
                header[2] == 0xff.toByte() -> "jpg"
            length >= 8 && header.copyOf(8).contentEquals(PNG_HEADER) -> "png"
            length >= 12 && String(header, 0, 4, Charsets.US_ASCII) == "RIFF" &&
                String(header, 8, 4, Charsets.US_ASCII) == "WEBP" -> "webp"
            length >= 6 && String(header, 0, 6, Charsets.US_ASCII) in listOf("GIF87a", "GIF89a") -> "gif"
            else -> null
        }
    }

    private fun fitsCover(original: ByteArray): Boolean {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(original, 0, original.size, options)
        return options.outWidth in 1..MAX_COVER_DIMENSION && options.outHeight in 1..MAX_COVER_DIMENSION
    }

    private fun encodeCover(bitmap: Bitmap, region: Rect): ExportedPageImage {
        val maxDimension = maxOf(region.width(), region.height())
        var limit = minOf(MAX_COVER_DIMENSION, maxOf(bitmap.width, bitmap.height))
        val output = ByteArrayOutputStream()
        while (true) {
            val scale = minOf(1.0, limit.toDouble() / maxDimension)
            val width = (region.width() * scale).roundToInt().coerceAtLeast(1)
            val height = (region.height() * scale).roundToInt().coerceAtLeast(1)
            val scaled = Bitmap.createScaledBitmap(bitmap, width, height, true)
            try {
                for (quality in intArrayOf(90, 80)) {
                    output.reset()
                    if (!scaled.compress(Bitmap.CompressFormat.JPEG, quality, output)) {
                        throw IOException("Unable to encode cover")
                    }
                    if (output.size() < MAX_COVER_BYTES) {
                        return ExportedPageImage(output.toByteArray(), "image/jpeg", "jpg")
                    }
                }
            } finally {
                if (scaled !== bitmap) scaled.recycle()
            }
            if (limit == 1) throw IOException("Cover exceeds upload limit")
            limit /= 2
        }
    }

    suspend fun edgeColor(book: ReaderBook, page: ReaderPage, half: PageHalf, cropBorders: Boolean): Int? {
        val sampled = if (cropBorders) null else read(book, page) { stream ->
            val options = BitmapFactory.Options().apply { inSampleSize = 16 }
            val bitmap = BitmapFactory.decodeStream(stream, null, options) ?: return@read null
            try {
                val region = half.region(bitmap.width, bitmap.height)
                if (region.isEmpty) return@read null
                averageColor(intArrayOf(
                    bitmap.getPixel(region.left, region.top), bitmap.getPixel(region.right - 1, region.top),
                    bitmap.getPixel(region.left, region.bottom - 1), bitmap.getPixel(region.right - 1, region.bottom - 1),
                ))
            } finally {
                bitmap.recycle()
            }
        }
        return sampled ?: read(book, page) { stream ->
            val decoder = ImageDecoder.newInstance(stream, cropBorders && half == PageHalf.FULL) ?: return@read null
            try {
                val bounds = pageImageRegion(decoder, half, cropBorders)
                if (bounds.isEmpty) return@read null
                val width = minOf(bounds.width(), 16)
                val height = minOf(bounds.height(), 16)
                val pixels = IntArray(4)
                for (index in pixels.indices) {
                    val left = if (index % 2 == 0) bounds.left else bounds.right - width
                    val top = if (index < 2) bounds.top else bounds.bottom - height
                    val corner = decoder.decode(Rect(left, top, left + width, top + height)) ?: continue
                    try {
                        pixels[index] = corner.getPixel(corner.width / 2, corner.height / 2)
                    } finally {
                        corner.recycle()
                    }
                }
                averageColor(pixels)
            } finally {
                decoder.recycle()
            }
        }
    }

    private fun averageColor(pixels: IntArray): Int? {
        val opaque = pixels.filter { Color.alpha(it) >= 128 }
        if (opaque.isEmpty()) return null
        return Color.rgb(
            opaque.sumOf(Color::red) / opaque.size,
            opaque.sumOf(Color::green) / opaque.size,
            opaque.sumOf(Color::blue) / opaque.size,
        )
    }

    private suspend fun <T> withPageStream(
        book: ReaderBook, page: ReaderPage, background: Boolean = false, consume: (FileInputStream) -> T,
    ): T = openFile(book, page, background).use { input ->
        withContext(if (background) backgroundDecodes else visibleDecodes) { consume(input) }
    }

    private suspend fun openFile(
        book: ReaderBook, page: ReaderPage, background: Boolean = false, original: Boolean = false,
    ): FileInputStream {
        val key = PageCacheKey(book.id, page.number, lowBw = !original && lowBandwidth, original = original)
        var opened: FileInputStream? = null
        try {
            return withContext(Dispatchers.IO) {
                val stream = if (background || original) {
                    // Prefetch and exports never own the display request's page lock.
                    cachedStream(key) ?: fetchFile(key, page, background)
                } else {
                    page.downloadLock.withLock { cachedStream(key) ?: fetchFile(key, page, background = false) }
                }
                stream.also { opened = it }
            }
        } catch (error: Throwable) {
            runCatching { opened?.close() }
            throw error
        }
    }

    private fun cachedStream(key: PageCacheKey): FileInputStream? = synchronized(files) {
        checkOpen()
        val entry = files[key] ?: return@synchronized null
        try {
            entry.file.inputStream()
        } catch (_: FileNotFoundException) {
            bytes -= entry.bytes
            files.remove(key)
            null
        }
    }

    private suspend fun fetchFile(key: PageCacheKey, page: ReaderPage, background: Boolean): FileInputStream {
        val fetches = if (background) backgroundFetches else visibleFetches
        return fetches.withPermit {
            cachedStream(key)?.let { return@withPermit it }
            val (temporary, revision) = synchronized(files) {
                checkOpen()
                File.createTempFile("page-", ".part", directory) to page.cacheRevision
            }
            val reportProgress = !background && !key.original
            try {
                val transfer: (InputStream, Long) -> Unit = { input, length ->
                    if (length > MAX_PAGE_BYTES) throw IOException("Page exceeds cache limit")
                    val stream = if (!reportProgress) input else input.withByteProgress(length) { loaded, total ->
                        page.transfer.value = PageTransfer(loaded, total)
                    }
                    temporary.outputStream().buffered().use { output ->
                        val buffer = ByteArray(32 * 1024)
                        var total = 0L
                        while (true) {
                            val count = stream.read(buffer)
                            if (count == -1) break
                            total += count
                            if (total > MAX_PAGE_BYTES) throw IOException("Page exceeds cache limit")
                            output.write(buffer, 0, count)
                        }
                        if (length >= 0 && total != length) throw IOException("Incomplete page download")
                        if (total == 0L) throw IOException("Empty page")
                    }
                }
                try {
                    fetchPage(key, background, transfer)
                } catch (error: ReaderHttpError) {
                    if (background || (error.status != 502 && error.status != 503)) throw error
                    retryDelay(VISIBLE_PAGE_RETRY_DELAY_MS)
                    coroutineContext.ensureActive()
                    synchronized(files) { checkOpen() }
                    fetchPage(key, background, transfer)
                }
                coroutineContext.ensureActive()
                synchronized(files) {
                    checkOpen()
                    if (page.cacheRevision != revision) throw CancellationException("Page invalidated")
                    cachedStream(key)?.let { return@synchronized it }
                    val input = temporary.inputStream()
                    val entry = Cached(temporary, temporary.length())
                    files[key] = entry
                    bytes += entry.bytes
                    trim()
                    input
                }
            } finally {
                if (reportProgress) page.transfer.value = null
                synchronized(files) {
                    if (files[key]?.file != temporary) temporary.delete()
                }
            }
        }
    }

    private fun checkOpen() {
        if (closed) throw CancellationException("Reader closed")
        if (!sessionCurrent()) throw ReaderHttpError(409, "USER_CONTEXT_MISMATCH")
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
        private val visibleDecodes = Dispatchers.IO.limitedParallelism(2)
        private val backgroundDecodes = Dispatchers.IO.limitedParallelism(1)
        private const val VISIBLE_PAGE_RETRY_DELAY_MS = 400L
        private const val MAX_PAGE_BYTES = 96L * 1024 * 1024
        private const val MAX_CACHE_BYTES = 192L * 1024 * 1024
        private const val MAX_EXPORT_PIXELS = 16L * 1024 * 1024
        private const val MAX_ORIGINAL_COVER_BYTES = 4L * 1024 * 1024
        private const val MAX_COVER_BYTES = 8 * 1024 * 1024
        private const val MAX_COVER_DIMENSION = 2400
        private val PNG_HEADER = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
        private val pruneOldDirectories = java.util.concurrent.atomic.AtomicBoolean()
    }
}
