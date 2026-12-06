(() => {
    function hasNativeReaderReturnHandler() {
        if (typeof window.__mangaalphaOnReaderReturn === 'function') return true;
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        return Boolean(root && typeof root.getAttribute === 'function' && (
            root.getAttribute('data-reader-return-native') === '1' ||
            root.getAttribute('data-mangaalpha-reader-return') === 'native'
        ));
    }

    if (window.__mangaAlphaReaderReturn || hasNativeReaderReturnHandler()) return;
    window.__mangaAlphaReaderReturn = true;

    function node(tag, className, text = '') {
        const element = document.createElement(tag);
        element.className = className;
        element.textContent = text;
        return element;
    }

    function badgeText(page, total) {
        return `第 ${page}${total > 0 ? ` / ${total}` : ''} 页`;
    }

    function replaceMarkAction(container, update, headers) {
        const button = container.querySelector(
            '[data-book-read], [data-book-unread], #bk-mark-read, #bk-mark-unread',
        );
        if (!button) return;
        const completed = update.completed ?? (update.page >= update.total);
        const wasCompleted = button.hasAttribute('data-book-unread') || button.id === 'bk-mark-unread';
        if (completed === wasCompleted) return;
        const next = button.cloneNode();
        if (button.id) next.id = completed ? 'bk-mark-unread' : 'bk-mark-read';
        if (!button.id) {
            next.removeAttribute(completed ? 'data-book-read' : 'data-book-unread');
            next.setAttribute(completed ? 'data-book-unread' : 'data-book-read', update.bookId);
        }
        next.textContent = completed ? '标为未读' : '标为已读';
        next.addEventListener('click', async () => {
            const url = `/api/v1/books/${encodeURIComponent(update.bookId)}/read-progress`;
            next.disabled = true;
            try {
                const response = await fetch(url, completed ? {method: 'DELETE', headers} : {
                    method: 'PATCH',
                    headers: {...headers, 'Content-Type': 'application/json'},
                    body: JSON.stringify({completed: true}),
                });
                if (response.ok && next.isConnected) window.dispatchEvent(new PopStateEvent('popstate'));
            } catch (_) {
                // The control remains available for a subsequent attempt.
            } finally {
                next.disabled = false;
            }
        });
        button.replaceWith(next);
    }

    function refreshVisibleBooks(updates, headers) {
        for (const link of document.querySelectorAll('a[href^="/reader/series/"]')) {
            const url = new URL(link.href);
            const id = url.pathname.match(/^\/reader\/series\/[^/]+\/book\/([A-Za-z0-9_-]+)\/?$/)?.[1];
            const update = updates.get(id);
            if (!update || url.searchParams.has('incognito')) continue;
            const {page, total} = update;
            const done = update.completed ?? (page >= total);
            const progress = badgeText(page, total);
            url.searchParams.set('page', done ? 1 : page);
            link.href = url.pathname + url.search + url.hash;
            const row = link.closest('[data-book-row], [data-book-card], .detail-hero, .history-main, .history-sub-item');
            if (row?.matches('[data-book-row]')) {
                const badge = row.querySelector('.volume-meta .badge');
                if (badge) {
                    badge.className = done ? 'badge badge-success' : 'badge badge-accent';
                    badge.textContent = done ? '已读' : progress;
                }
                link.textContent = done ? '阅读' : '继续读';
                replaceMarkAction(row, update, headers);
            } else if (row?.matches('[data-book-card]')) {
                const cover = row.querySelector('.poster-thumb');
                if (cover) {
                    const badge = cover.querySelector('.poster-badge-top-right') || cover.appendChild(node('span', ''));
                    badge.className = 'poster-badge-top-right' + (done ? ' is-read' : '');
                    badge.textContent = done ? '已读' : `${page}/${total}`;
                    let bar = cover.querySelector('.poster-progress-bar span');
                    if (!bar) {
                        bar = node('span', '');
                        cover.appendChild(node('div', 'poster-progress-bar')).appendChild(bar);
                    }
                    bar.style.width = `${Math.min(100, Math.round(page * 100 / total))}%`;
                }
                link.textContent = done ? '阅读' : '继续读';
                replaceMarkAction(row, update, headers);
            } else if (row?.matches('.history-main, .history-sub-item')) {
                const badge = row.querySelector('.badge-accent, .badge-success');
                if (badge) {
                    badge.className = done ? 'badge badge-success' : 'badge badge-accent';
                    badge.textContent = done ? '已读完' : progress;
                }
            } else if (row?.matches('.detail-hero') && link.matches('.detail-cta > a') &&
                row.querySelector('#book-cover-img')) {
                link.textContent = done ? '▶ 立即在线阅读' : `▶ 继续阅读（第 ${page} 页）`;
                const badges = row.querySelector('.detail-badges');
                if (badges) {
                    const badge = [...badges.querySelectorAll('.badge')].find(
                        item => /^(已读完|第 \d.*页|阅读至第)/.test(item.textContent.trim()),
                    ) || badges.appendChild(node('span', ''));
                    badge.className = done ? 'badge badge-success' : 'badge badge-accent';
                    badge.textContent = done ? '已读完' : progress;
                }
                replaceMarkAction(row, update, headers);
            }
        }
    }

    async function refreshContinue(userId, headers) {
        if (hasNativeReaderReturnHandler()) return;
        const target = document.getElementById('home-continue');
        if (!target || location.pathname !== '/') return;
        const raw = localStorage.getItem(`fk115_display.${userId}.homeContinueSize`);
        const size = raw == null ? 8 : Math.max(0, Math.min(24, Number(raw)));
        if (!size) return;
        const merge = localStorage.getItem('fk115_merge_bangumi') === '1' ? 1 : 0;
        const response = await fetch(`/admin/api/bookshelf/continue-reading?size=${size}&merge_bangumi=${merge}`, {headers});
        if (!response.ok) return;
        const {content} = await response.json();
        if (hasNativeReaderReturnHandler() || !target.isConnected || location.pathname !== '/') return;
        if (!content?.length) {
            target.replaceChildren();
            return;
        }
        const section = node('section', 'section-block');
        const heading = node('div', 'section-head');
        heading.append(node('h2', '', '继续阅读'));
        const cards = node('div', 'continue-grid');
        section.append(heading, cards);
        for (const group of content) {
            const book = group.primary || group;
            if (!book.id || !book.seriesId) continue;
            const seriesId = encodeURIComponent(book.seriesId);
            const page = book.readProgress?.page || 1;
            const seriesUrl = `/series/${seriesId}${group.mergedByBangumi && group.bgmSubjectId ? '?versions=1' : ''}`;
            const seriesTitle = book.seriesTitle || book.name || '未命名';
            const cover = node('a', '');
            cover.href = seriesUrl;
            cover.setAttribute('data-nav', '');
            const image = node('img', '');
            image.src = `/api/v1/series/${seriesId}/thumbnail`;
            image.alt = '';
            image.loading = 'lazy';
            cover.append(image);

            const info = node('div', 'continue-info');
            const series = node('a', 'continue-series', seriesTitle);
            series.href = seriesUrl;
            series.title = seriesTitle;
            series.setAttribute('data-nav', '');
            const volume = node('div', 'continue-book', book.metadata?.title || book.name);
            volume.title = volume.textContent;
            const badges = node('div', 'continue-badges');
            badges.append(node('span', 'badge badge-accent', badgeText(page, book.media?.pagesCount)));
            if (group.otherInProgressCount > 0) {
                badges.append(node('span', 'badge', `另有 ${group.otherInProgressCount} 卷在读`));
            }
            info.append(series, volume, badges);

            const read = node('a', 'btn btn-primary btn-sm', '继续读');
            read.href = `/reader/series/${seriesId}/book/${encodeURIComponent(book.id)}?page=${page}`;
            const card = node('div', 'continue-card');
            card.append(cover, info, read);
            cards.append(card);
        }
        target.replaceChildren(section);
    }

    window.addEventListener('mangaalpha:reader-return', event => {
        if (hasNativeReaderReturnHandler()) return;
        const {userId, progress} = event.detail || {};
        if (!userId || !Array.isArray(progress) || !progress.length) return;
        const updates = new Map(progress.map(entry => [entry.bookId, entry]));
        const headers = {'X-FK115-User-Id': userId, 'X-FK115-UI': '1'};
        refreshVisibleBooks(updates, headers);
        refreshContinue(userId, headers).catch(() => {});
    });
})();
