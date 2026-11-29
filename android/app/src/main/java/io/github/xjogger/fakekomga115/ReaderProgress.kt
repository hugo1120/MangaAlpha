package io.github.xjogger.fakekomga115

import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import java.io.IOException

internal class ReaderProgress(private val api: ReaderApi, private val incognito: Boolean) {
    data class Position(val book: ReaderBook, val page: Int, val total: Int)

    private val pending = linkedMapOf<String, Position>()
    private val saved = linkedMapOf<String, Position>()
    private var debounce: Job? = null
    private var writing: Job? = null
    val changed: Collection<Position> get() = saved.values
    val hasPending: Boolean get() = pending.isNotEmpty()

    fun viewed(book: ReaderBook, page: Int, total: Int) {
        val position = Position(book, page, total)
        if (incognito || pending[book.id] == position || (pending[book.id] == null && saved[book.id] == position)) {
            return
        }
        pending[book.id] = position
        debounce?.cancel()
        debounce = ReaderWrites.scope.launch {
            delay(450)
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
                        api.progress(position.book.id, position.page, position.total)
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
