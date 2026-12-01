package httpserver

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

type koboBookmark struct {
	LastModified    time.Time       `json:"LastModified"`
	ProgressPercent *float64        `json:"ProgressPercent,omitempty"`
	ContentPercent  *float64        `json:"ContentSourceProgressPercent,omitempty"`
	Location        json.RawMessage `json:"Location,omitempty"`
}

type koboStatus struct {
	LastModified time.Time `json:"LastModified"`
	Status       string    `json:"Status"`
	TimesStarted int       `json:"TimesStartedReading"`
}

type koboReadingState struct {
	EntitlementID     string          `json:"EntitlementId"`
	Created           time.Time       `json:"Created"`
	LastModified      time.Time       `json:"LastModified"`
	PriorityTimestamp time.Time       `json:"PriorityTimestamp"`
	StatusInfo        koboStatus      `json:"StatusInfo"`
	CurrentBookmark   koboBookmark    `json:"CurrentBookmark"`
	Statistics        json.RawMessage `json:"Statistics,omitempty"`
}

func (i koboItem) readingState(progress database.BookReadProgress) json.RawMessage {
	created, updated := i.created(), i.created()
	status := "ReadyToRead"
	percent, page := 0.0, 0
	var location json.RawMessage
	if u := i.upload; u.ID != "" {
		var stored koboReadingState
		if u.LastReadAt > 0 {
			if json.Unmarshal([]byte(u.ReadingStateJSON), &stored) == nil && !stored.LastModified.IsZero() {
				return json.RawMessage(u.ReadingStateJSON)
			}
			updated, percent = time.Unix(u.LastReadAt, 0).UTC(), u.ProgressPercent
			status = "Reading"
			if u.Completed {
				status = "Finished"
			}
		}
	} else if !progress.UpdatedAt.IsZero() {
		updated = progress.UpdatedAt.UTC()
		if progress.Page != nil {
			page = *progress.Page
			status = "Reading"
		}
		if i.book.PageCount > 0 {
			percent = min(100, 100*float64(page)/float64(i.book.PageCount))
		}
		if progress.Completed {
			status, percent = "Finished", 100
			page = max(page, i.book.PageCount)
		}
		if page > 0 {
			location, _ = json.Marshal(map[string]string{
				"Type": "KoboSpan", "Value": "kobo.1.1", "Source": fmt.Sprintf("OEBPS/page-%d.xhtml", page),
			})
		}
	}
	state := koboReadingState{
		EntitlementID: i.id(), Created: created, LastModified: updated, PriorityTimestamp: updated,
		StatusInfo:      koboStatus{LastModified: updated, Status: status},
		CurrentBookmark: koboBookmark{LastModified: updated, ProgressPercent: &percent, ContentPercent: new(float64), Location: location},
	}
	if status != "ReadyToRead" {
		state.StatusInfo.TimesStarted = 1
	}
	state.Statistics, _ = json.Marshal(map[string]any{"LastModified": updated, "SpentReadingMinutes": 0, "RemainingTimeMinutes": 0})
	raw, _ := json.Marshal(state)
	return raw
}

func (s *Server) koboGetState(w http.ResponseWriter, r *http.Request) {
	i, err := s.koboLookup(r)
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	var progress database.BookReadProgress
	if i.book.ID != "" {
		progress, _, err = s.store.BookReadProgress(r.Context(), i.book.ID)
		if err != nil {
			s.writeDBError(w, r, err)
			return
		}
	}
	writeJSON(w, 200, []json.RawMessage{i.readingState(progress)})
}

func (s *Server) koboPutState(w http.ResponseWriter, r *http.Request) {
	i, err := s.koboLookup(r)
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	var request struct {
		koboReadingState
		ReadingStates []koboReadingState `json:"ReadingStates"`
	}
	// Kobo adds firmware-specific state fields. Preserve bookmark and statistics
	// payloads while accepting additional fields in the envelope.
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&request); err != nil {
		writeError(w, 400, "INVALID_KOBO_STATE", "Invalid Kobo reading state.")
		return
	}
	state := request.koboReadingState
	if len(request.ReadingStates) == 1 {
		state = request.ReadingStates[0]
	}
	percent := 0.0
	if state.CurrentBookmark.ProgressPercent != nil {
		percent = *state.CurrentBookmark.ProgressPercent
	}
	status := state.StatusInfo.Status
	state.LastModified = state.LastModified.UTC()
	if len(request.ReadingStates) > 1 || (state.EntitlementID != "" && state.EntitlementID != i.id() && state.EntitlementID != i.book.ID) ||
		state.LastModified.Unix() <= 0 || percent < 0 || percent > 100 ||
		(status != "ReadyToRead" && status != "Reading" && status != "Finished") {
		writeError(w, 400, "INVALID_KOBO_STATE", "Invalid Kobo reading state.")
		return
	}
	if status == "Finished" {
		percent = 100
	}
	if status == "ReadyToRead" {
		percent = 0
	}
	state.EntitlementID = i.id()
	if state.Created.IsZero() {
		state.Created = i.created()
	}
	if state.PriorityTimestamp.IsZero() {
		state.PriorityTimestamp = state.LastModified
	}
	if state.StatusInfo.LastModified.IsZero() {
		state.StatusInfo.LastModified = state.LastModified
	}
	if state.CurrentBookmark.LastModified.IsZero() {
		state.CurrentBookmark.LastModified = state.LastModified
	}
	ctx := r.Context()
	if i.upload.ID != "" {
		state.CurrentBookmark.ProgressPercent = &percent
		err = s.updateKoboUploadState(ctx, koboDevice(r).ID, i.upload.ID, state, percent)
	} else {
		var updated, finished bool
		updated, finished, err = s.updateKoboComicState(ctx, i.book, state, percent)
		if err == nil && updated {
			userID := database.UserIDFromContext(ctx)
			s.sse.PublishForUser(userID, "ReadProgressChanged", map[string]any{"bookId": i.book.ID, "userId": userID})
			if finished {
				s.notifyBangumiTracker(ctx, i.book.SeriesID)
			}
		}
	}
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	success := map[string]string{"Result": "Success"}
	writeJSON(w, 200, map[string]any{"RequestResult": "Success", "UpdateResults": []any{map[string]any{
		"EntitlementId": i.id(), "CurrentBookmarkResult": success, "StatusInfoResult": success,
		"StatisticsResult": map[string]string{"Result": "Ignored"},
	}}})
}

func koboLocationPage(raw json.RawMessage) int {
	var location struct{ Source, Value string }
	if json.Unmarshal(raw, &location) != nil {
		_ = json.Unmarshal(raw, &location.Value)
	}
	if stem, ok := strings.CutPrefix(strings.TrimSuffix(path.Base(location.Source), ".xhtml"), "page-"); ok {
		n, _ := strconv.Atoi(stem)
		return n
	}
	n, _ := strconv.Atoi(location.Value)
	return n
}

func (s *Server) updateKoboComicState(ctx context.Context, book database.Book, state koboReadingState, percent float64) (bool, bool, error) {
	tx, err := s.store.DB().BeginTx(ctx, nil)
	if err != nil {
		return false, false, err
	}
	defer tx.Rollback()
	// Compare RFC3339 instants in Go to retain nanosecond precision and honor resets.
	rows, err := tx.QueryContext(ctx, `
WITH targets AS (
 SELECT id,series_id FROM books WHERE id=?
 UNION
 SELECT b.id,b.series_id FROM union_book_sources u JOIN books b ON b.id=u.source_book_id WHERE u.union_book_id=?
)
SELECT t.id,t.series_id,p.updated_at,COALESCE(p.completed,0),d.deleted_at
FROM targets t LEFT JOIN book_read_progress p ON p.book_id=t.id AND p.user_id=?
LEFT JOIN book_read_progress_tombstones d ON d.book_id=t.id AND d.user_id=?`,
		book.ID, book.ID, database.UserIDFromContext(ctx), database.UserIDFromContext(ctx))
	if err != nil {
		return false, false, err
	}
	type target struct {
		id, series       string
		updated, deleted sql.NullString
		completed        bool
	}
	var targets []target
	for rows.Next() {
		var t target
		if err := rows.Scan(&t.id, &t.series, &t.updated, &t.completed, &t.deleted); err != nil {
			rows.Close()
			return false, false, err
		}
		if t.id == book.ID {
			targets = append([]target{t}, targets...)
		} else {
			targets = append(targets, t)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return false, false, err
	}
	if len(targets) == 0 || targets[0].id != book.ID {
		return false, false, sql.ErrNoRows
	}

	status, stamp := state.StatusInfo.Status, state.LastModified.Format(time.RFC3339Nano)
	page := koboLocationPage(state.CurrentBookmark.Location)
	if book.PageCount > 0 {
		if state.CurrentBookmark.ProgressPercent != nil && (page <= 0 || page > book.PageCount) {
			page = int(math.Round(percent * float64(book.PageCount) / 100))
		}
		page = min(max(page, 1), book.PageCount)
	}
	var pageValue, completedAt any
	completed := status == "Finished"
	if completed {
		completedAt = stamp
		if book.PageCount > 0 {
			page = book.PageCount
		}
	}
	if page > 0 && status != "ReadyToRead" {
		pageValue = page
	}
	userID := database.UserIDFromContext(ctx)
	for index, t := range targets {
		updated, _ := time.Parse(time.RFC3339Nano, t.updated.String)
		deleted, _ := time.Parse(time.RFC3339Nano, t.deleted.String)
		if !state.LastModified.After(updated) || !state.LastModified.After(deleted) {
			if index == 0 {
				return false, false, nil
			}
			continue
		}
		if _, err := tx.ExecContext(ctx, `
INSERT INTO book_read_progress(user_id,book_id,series_id,completed,page,read_date,completed_at,updated_at)
VALUES(?,?,?,?,?,?,?,?)
ON CONFLICT(user_id,book_id) DO UPDATE SET series_id=excluded.series_id,completed=excluded.completed,
 page=excluded.page,read_date=excluded.read_date,completed_at=excluded.completed_at,updated_at=excluded.updated_at`,
			userID, t.id, t.series, completed, pageValue, stamp, completedAt, stamp); err != nil {
			return false, false, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM book_read_progress_tombstones WHERE user_id=? AND book_id=?`, userID, t.id); err != nil {
			return false, false, err
		}
	}
	err = tx.Commit()
	return err == nil, completed && !targets[0].completed, err
}

func (s *Server) updateKoboUploadState(ctx context.Context, deviceID, id string, state koboReadingState, percent float64) error {
	tx, err := s.store.DB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	userID := database.UserIDFromContext(ctx)
	var lastRead int64
	var raw string
	err = tx.QueryRowContext(ctx, `SELECT last_read_at,reading_state_json FROM kobo_uploads
WHERE user_id=? AND id=? AND deleted_at=0 AND (target_device_id='' OR target_device_id=?)`, userID, id, deviceID).Scan(&lastRead, &raw)
	if err != nil {
		return err
	}
	last := time.Unix(lastRead, 0)
	var old koboReadingState
	if json.Unmarshal([]byte(raw), &old) == nil && old.LastModified.Unix() == lastRead {
		last = old.LastModified
	}
	if !state.LastModified.After(last) {
		return nil
	}
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `UPDATE kobo_uploads SET progress_percent=?,completed=?,reading_state_json=?,last_read_at=?,updated_at=?
WHERE user_id=? AND id=?`, percent, state.StatusInfo.Status == "Finished", string(data), state.LastModified.Unix(), time.Now().Unix(), userID, id)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Server) writeKoboItemError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return
	}
	s.writeDBError(w, r, err)
}
