package archive

import (
	"context"
	"sync"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

const (
	maxPagePrefetchWorkers = 2
	pagePrefetchTimeout    = 15 * time.Second
)

type pagePrefetcher struct {
	ctx    context.Context
	cancel context.CancelFunc
	read   func(context.Context, database.Book, int) (PageData, error)

	mu      sync.Mutex
	active  map[string]struct{}
	workers sync.WaitGroup
}

func newPagePrefetcher(read func(context.Context, database.Book, int) (PageData, error)) *pagePrefetcher {
	ctx, cancel := context.WithCancel(context.Background())
	return &pagePrefetcher{ctx: ctx, cancel: cancel, read: read, active: make(map[string]struct{})}
}

func (p *pagePrefetcher) start(book database.Book, afterPage, count int) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, active := p.active[book.ID]; active || len(p.active) >= maxPagePrefetchWorkers || p.ctx.Err() != nil {
		return false
	}
	p.active[book.ID] = struct{}{}
	p.workers.Add(1)
	go func() {
		defer p.workers.Done()
		defer func() {
			p.mu.Lock()
			delete(p.active, book.ID)
			p.mu.Unlock()
		}()
		ctx, cancel := context.WithTimeout(p.ctx, pagePrefetchTimeout)
		defer cancel()
		for page := afterPage + 1; count > 0 && ctx.Err() == nil; page, count = page+1, count-1 {
			result, err := p.read(ctx, book, page)
			if err != nil || page >= result.TotalPages {
				return
			}
		}
	}()
	return true
}

func (p *pagePrefetcher) close() {
	p.mu.Lock()
	p.cancel()
	p.mu.Unlock()
	p.workers.Wait()
}
