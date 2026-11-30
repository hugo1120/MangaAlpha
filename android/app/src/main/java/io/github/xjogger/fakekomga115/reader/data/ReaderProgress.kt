package io.github.xjogger.fakekomga115.reader.data

import io.github.xjogger.fakekomga115.reader.model.ReaderWrites
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import java.io.IOException

internal data class ProgressUpdate(val book: ReaderBook, val page: Int, val total: Int, val completed: Boolean)

internal class ReaderProgress(private val api: ReaderApi, private val incognito: Boolean) {
    private val pending = linkedMapOf<String, ProgressUpdate>()
    private val saved = linkedMapOf<String, ProgressUpdate>()
    private var debounce: Job? = null
    private var writing: Job? = null
    val changed: Collection<ProgressUpdate> get() = saved.values
    val hasPending: Boolean get() = pending.isNotEmpty()

    fun viewed(book: ReaderBook, page: Int, total: Int, pageFinished: Boolean = true) {
        val position = ProgressUpdate(book, page, total, completed = page >= total && pageFinished)
        if (incognito || pending[book.id] == position || (pending[book.id] == null && saved[book.id] == position)) {
            return
        }
        pending[book.id] = position
        debounce?.cancel()
        debounce = ReaderWrites.scope.launch {
            delay(450)
            debounce = null
            flush()
        }
    }

    fun flush(): Job? {
        debounce?.cancel()
        debounce = null
        writing?.takeIf { it.isActive }?.let { return it }
        if (pending.isEmpty()) return null
        // Keep the queue on Main. IO is asynchronous, so a newer page can replace a pending
        // value while the previous write is in flight.
        return ReaderWrites.scope.launch {
            while (pending.isNotEmpty()) {
                val position = pending.values.first()
                try {
                    ReaderWrites.progress.withLock {
                        api.progress(position.book.id, position.page, position.total, position.completed)
                    }
                } catch (_: IOException) {
                    // A subsequent turn, pause, or explicit exit can retry the latest position.
                    return@launch
                }
                saved[position.book.id] = position
                if (pending[position.book.id] == position) pending.remove(position.book.id)
            }
        }.also { writing = it }
    }
}
