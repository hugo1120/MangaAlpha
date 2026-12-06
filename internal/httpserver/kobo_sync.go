package httpserver

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/xJogger/fake-komga-115/internal/archive"
	"github.com/xJogger/fake-komga-115/internal/database"
)

const koboSyncPageSize = 100

// Each committed page retains its change IDs for a retry of the previous cursor.
type koboSyncPoint struct {
	Cursor    string                     `json:"cursor"`
	Previous  string                     `json:"previous,omitempty"`
	Page      []database.KoboEntitlement `json:"page,omitempty"`
	StateOnly map[string]bool            `json:"stateOnly,omitempty"`
	More      bool                       `json:"more,omitempty"`
	SentAt    *time.Time                 `json:"sentAt,omitempty"`
}

func koboCursor(cursor string) string {
	raw, _ := json.Marshal(map[string]string{"cursor": cursor})
	return base64.StdEncoding.EncodeToString(raw)
}

func (s *Server) koboSync(w http.ResponseWriter, r *http.Request) {
	var received koboSyncPoint
	raw := r.Header.Get("x-kobo-synctoken")
	if raw != "" {
		jsonCursor, ok := decodeKoboCursor(raw)
		if !ok || json.Unmarshal([]byte(jsonCursor), &received) != nil {
			writeError(w, 400, "INVALID_SYNC_TOKEN", "Invalid Kobo sync token.")
			return
		}
	}
	ctx := r.Context()
	device := koboDevice(r)
	plan, err := s.kobo.PlanSync(ctx, device.ID)
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	var current koboSyncPoint
	_ = json.Unmarshal([]byte(plan.PreviousPoint), &current)
	replay := current.Cursor != "" && received.Cursor == current.Previous
	full := raw == "" && !replay
	if raw != "" && !replay && received.Cursor != current.Cursor {
		writeError(w, http.StatusConflict, "KOBO_SYNC_CONFLICT", "The Kobo sync cursor is no longer current.")
		return
	}

	items := make(map[string]koboItem, len(plan.Books)+len(plan.Uploads))
	for _, book := range plan.Books {
		i := koboItem{book: book}
		items[i.id()] = i
	}
	for _, upload := range plan.Uploads {
		i := koboItem{upload: upload}
		items[i.id()] = i
	}

	now := time.Now().UTC()
	next := current
	more := current.More || len(plan.Changes) > 0
	var pendingRemovals []string
	if !replay {
		cs := plan.Changes
		previous := current.Cursor
		if full {
			previous = ""
			// Active and removed items are disjoint and each list contains unique IDs.
			var removals []database.KoboEntitlement
			for _, change := range plan.Changes {
				if change.IsRemoved {
					removals = append(removals, change)
				}
			}
			if len(removals) > koboSyncPageSize {
				for _, change := range removals[koboSyncPageSize:] {
					pendingRemovals = append(pendingRemovals, change.ItemType+":"+change.ItemID)
				}
			}
			cs = append(removals, plan.Active...)
		}
		more = len(cs) > koboSyncPageSize
		if more {
			cs = cs[:koboSyncPageSize]
		}
		next = koboSyncPoint{Cursor: rand.Text(), Previous: previous, Page: cs, More: more, StateOnly: make(map[string]bool), SentAt: &now}
		if !full {
			for _, c := range cs {
				id := c.ItemType + ":" + c.ItemID
				if plan.StateOnly[id] {
					next.StateOnly[id] = true
				}
			}
		}
	}
	base := s.koboEndpoint(r)
	sentAt := now
	if next.SentAt != nil {
		sentAt = *next.SentAt
	}
	var positionedBooks []database.Book
	for _, c := range next.Page {
		i := items[c.ItemType+":"+c.ItemID]
		if !c.IsRemoved && i.book.ID != "" && koboProgressHasPosition(plan.Progress[i.book.ID]) {
			positionedBooks = append(positionedBooks, i.book)
		}
	}
	pageMaps := s.kobo.CachedComicPageMaps(ctx, positionedBooks, device, !replay)
	results := make([]any, 0, len(next.Page))
	newBooks := make([]database.Book, 0, len(next.Page))
	for _, c := range next.Page {
		id := c.ItemType + ":" + c.ItemID
		i, active := items[id]
		if c.IsRemoved || !active {
			results = append(results, map[string]any{"ChangedEntitlement": map[string]any{
				"BookEntitlement": koboEntitlement(id, sentAt, sentAt, true),
				"BookMetadata": map[string]any{"Title": id, "RevisionId": id, "EntitlementId": id,
					"CrossRevisionId": id, "WorkId": id},
			}})
			continue
		}
		progress := plan.Progress[i.book.ID]
		if next.StateOnly[id] {
			results = append(results, map[string]any{"ChangedReadingState": map[string]any{
				"ReadingState": s.koboReadingState(i, progress, pageMaps[i.book.ID]),
			}})
			continue
		}
		results = append(results, map[string]any{"NewEntitlement": map[string]any{
			"BookEntitlement": koboEntitlement(id, i.created(), i.modified(), false),
			"BookMetadata":    i.metadata(base), "ReadingState": s.koboReadingState(i, progress, pageMaps[i.book.ID]),
		}})
		if !replay && i.book.ID != "" && !archive.IsEPUB(i.book.Name) {
			newBooks = append(newBooks, i.book)
		}
	}
	if !replay {
		encoded, err := json.Marshal(next)
		if err != nil {
			s.writeDBError(w, r, err)
			return
		}
		err = s.store.CommitKoboSync(ctx, device.ID, plan.PreviousPoint, string(encoded), now.Unix(), next.Page, full, pendingRemovals...)
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusConflict, "KOBO_SYNC_CONFLICT", "Another request updated this device's sync.")
			return
		}
		if err != nil {
			s.writeDBError(w, r, err)
			return
		}
	}
	if len(newBooks) != 0 {
		if _, err := s.kobo.EnqueueComics(ctx, device.ID, newBooks, false); err != nil {
			s.logger.Warn("Unable to enqueue Kobo sync conversions")
		}
	}
	w.Header().Set("x-kobo-synctoken", koboCursor(next.Cursor))
	if more {
		w.Header().Set("x-kobo-sync", "continue")
	}
	writeJSON(w, 200, results)
}

func (i koboItem) created() time.Time {
	if i.upload.ID != "" {
		return time.Unix(i.upload.CreatedAt, 0).UTC()
	}
	return i.book.CreatedAt.UTC()
}

func koboEntitlement(id string, created, modified time.Time, removed bool) map[string]any {
	return map[string]any{
		"Id": id, "CrossRevisionId": id, "RevisionId": id, "IsRemoved": removed, "Created": created,
		"LastModified": modified, "Accessibility": "Full", "Status": "Active", "OriginCategory": "Imported",
		"IsHiddenFromArchive": false, "IsLocked": false, "ActivePeriod": map[string]any{"From": created},
	}
}
