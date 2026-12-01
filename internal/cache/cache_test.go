package cache

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestGetOrLoadRetriesAfterBackgroundDeadline(t *testing.T) {
	store, err := database.Open(filepath.Join(t.TempDir(), "cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	manager, err := New(store, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	started := make(chan struct{})
	joined := make(chan struct{}, 1)
	backgroundDone := make(chan error, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	prefetchCtx, cancelPrefetch := context.WithTimeout(ctx, time.Millisecond)
	defer cancelPrefetch()
	go func() {
		_, _, err := manager.GetOrLoad(prefetchCtx, TypePage, "page", 0, func(loadCtx context.Context) ([]byte, error) {
			close(started)
			select {
			case <-joined:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			<-loadCtx.Done()
			return nil, fmt.Errorf("read prefetched page: %w", loadCtx.Err())
		})
		backgroundDone <- err
	}()
	<-started

	foreground := flightWaitContext{Context: ctx, waiting: joined}
	data, hit, err := manager.GetOrLoad(foreground, TypePage, "page", 0, func(ctx context.Context) ([]byte, error) {
		return []byte("foreground page"), ctx.Err()
	})
	if string(data) != "foreground page" || hit || err != nil {
		t.Fatalf("foreground load: data=%q hit=%v err=%v", data, hit, err)
	}
	if err := <-backgroundDone; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("background load: %v", err)
	}
	if data, hit, err := manager.Get(ctx, TypePage, "page"); string(data) != "foreground page" || !hit || err != nil {
		t.Fatalf("cached page: data=%q hit=%v err=%v", data, hit, err)
	}
}

type flightWaitContext struct {
	context.Context
	waiting chan<- struct{}
}

func (c flightWaitContext) Done() <-chan struct{} {
	select {
	case c.waiting <- struct{}{}:
	default:
	}
	return c.Context.Done()
}

func TestEnforceLimit(t *testing.T) {
	store, err := database.Open(t.TempDir() + "/test.db")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	manager, err := New(store, t.TempDir()+"/cache")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := manager.Put(ctx, TypeRange, "first", make([]byte, 60), 0); err != nil {
		t.Fatal(err)
	}
	if err := manager.Put(ctx, TypeRange, "second", make([]byte, 60), 0); err != nil {
		t.Fatal(err)
	}
	if err := manager.EnforceLimit(ctx, TypeRange, 100); err != nil {
		t.Fatal(err)
	}
	stats, err := manager.Stats(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if stats[0].Files != 1 || stats[0].Bytes != 60 {
		t.Fatalf("unexpected limited cache stats: %+v", stats[0])
	}
	if err := manager.EnforceLimit(ctx, TypeRange, 0); err != nil {
		t.Fatal(err)
	}
	if err := manager.Put(ctx, TypeRange, "third", make([]byte, 60), 0); err != nil {
		t.Fatal(err)
	}
	stats, err = manager.Stats(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if stats[0].Files != 2 || stats[0].Bytes != 120 {
		t.Fatalf("zero limit should be unlimited: %+v", stats[0])
	}
}

func TestPDFPagesSharePageCacheLimitAndCleanup(t *testing.T) {
	store, err := database.Open(filepath.Join(t.TempDir(), "cache.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	root := t.TempDir()
	manager, err := New(store, root)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	data := make([]byte, 60)
	if err := manager.Put(ctx, TypePage, "zip:page", data, 0); err != nil {
		t.Fatal(err)
	}
	// Make the ZIP entry unambiguously older than the PDF entry.
	if _, err := store.DB().ExecContext(ctx, "UPDATE cache_entries SET last_access_at='2000-01-01T00:00:00Z' WHERE cache_key='zip:page'"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Put(ctx, TypePDFPage, "pdf:render-v1:1", data, 100); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := manager.Get(ctx, TypePage, "zip:page"); ok || err != nil {
		t.Fatalf("old ZIP page survived the shared capacity limit: hit=%v err=%v", ok, err)
	}
	if _, err := os.Stat(manager.path(TypePDFPage, "pdf:render-v1:1")); err != nil {
		t.Fatalf("PDF page not stored under pdf-pages: %v", err)
	}
	if stats, err := manager.Stats(ctx); err != nil || stats[1].Files != 1 || stats[1].Bytes != int64(len(data)) {
		t.Fatalf("page cache stats=%+v err=%v", stats, err)
	}
	if err := manager.DeleteBookPages(ctx, []string{"pdf"}); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := manager.Get(ctx, TypePDFPage, "pdf:render-v1:1"); ok || err != nil {
		t.Fatalf("deleted book still has a PDF page: hit=%v err=%v", ok, err)
	}
	if err := manager.Put(ctx, TypePDFPage, "pdf:render-v1:1", data, 0); err != nil {
		t.Fatal(err)
	}
	if err := manager.Clear(ctx, "all"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := manager.Get(ctx, TypePDFPage, "pdf:render-v1:1"); ok || err != nil {
		t.Fatalf("clear all left the PDF page: hit=%v err=%v", ok, err)
	}
}
