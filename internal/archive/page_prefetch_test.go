package archive

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestPagePrefetchDeduplicatesAndDropsExcessWork(t *testing.T) {
	type read struct {
		book string
		page int
	}
	started := make(chan read, 8)
	finished := make(chan string, 8)
	p := newPagePrefetcher(func(ctx context.Context, book database.Book, page int) (PageData, error) {
		started <- read{book.ID, page}
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) > pagePrefetchTimeout {
			t.Error("prefetch work has no bounded deadline")
		}
		<-ctx.Done()
		finished <- book.ID
		return PageData{}, ctx.Err()
	})
	t.Cleanup(p.close)
	book := database.Book{ID: "first"}
	other := database.Book{ID: "second"}
	if !p.start(book, 3, 2) || p.start(book, 3, 2) || p.start(book, 4, 2) {
		t.Fatal("expected the first request to own the book's prefetch slot")
	}
	if !p.start(other, 3, 2) {
		t.Fatal("expected the second book to start")
	}
	for i := range 100 {
		if p.start(database.Book{ID: fmt.Sprint(i)}, 3, 2) {
			t.Fatal("work was admitted with both slots occupied")
		}
	}
	expected := map[read]bool{{"first", 4}: true, {"second", 4}: true}
	for range expected {
		select {
		case event := <-started:
			if !expected[event] {
				t.Fatalf("unexpected read: %+v", event)
			}
			expected[event] = false
		case <-time.After(time.Second):
			t.Fatal("prefetch worker did not start")
		}
	}

	p.close()
	if len(finished) != 2 || len(p.active) != 0 || len(started) != 0 {
		t.Fatal("shutdown did not drain exactly the active workers")
	}
	if p.start(book, 3, 2) {
		t.Fatal("prefetch accepted after shutdown")
	}
}
