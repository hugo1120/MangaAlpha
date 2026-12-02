package httpserver

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func (s *Server) bookshelfVersions(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	current, err := s.store.SeriesByID(ctx, chi.URLParam(r, "seriesID"))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, 404, "NOT_FOUND", "Series not found.")
		} else {
			s.writeDBErrorMessage(w, r, err, "Could not load series.")
		}
		return
	}
	scope := strings.TrimSpace(r.URL.Query().Get("library_id"))
	meta, err := s.store.SeriesMetadataByID(ctx, current)
	if err != nil {
		s.writeDBErrorMessage(w, r, err, "Could not load series metadata.")
		return
	}
	if current.EffectiveOneShot() || (meta.BgmSubjectID == nil || *meta.BgmSubjectID <= 0) || (scope != "" && current.LibraryID != scope) {
		writeJSON(w, 200, map[string]any{"versions": []any{}})
		return
	}
	visibleLibs, err := s.store.LibrariesBasic(ctx, true)
	if err != nil {
		s.writeDBErrorMessage(w, r, err, "Could not load visible libraries.")
		return
	}
	if len(visibleLibs) == 0 {
		writeJSON(w, 200, map[string]any{"versions": []any{}})
		return
	}
	args := []any{*meta.BgmSubjectID}
	for _, lib := range visibleLibs {
		args = append(args, lib.ID)
	}
	if scope != "" {
		args = append(args, scope)
	}
	query := bookshelfVersionsQuery(len(visibleLibs), s.store.ShowNSFW(ctx), scope != "")
	rows, err := s.store.DB().QueryContext(ctx, query, args...)
	if err != nil {
		s.writeDBErrorMessage(w, r, err, "Could not load versions.")
		return
	}
	defer rows.Close()
	type version struct {
		ID         string `json:"id"`
		Name       string `json:"name"`
		Library    string `json:"library"`
		Provider   string `json:"provider"`
		BooksCount int    `json:"booksCount"`
	}
	versions := make([]version, 0)
	for rows.Next() {
		var v version
		if err := rows.Scan(&v.ID, &v.Name, &v.Library, &v.Provider, &v.BooksCount); err != nil {
			s.writeDBErrorMessage(w, r, err, "Could not read versions.")
			return
		}
		versions = append(versions, v)
	}
	if err := rows.Err(); err != nil {
		s.writeDBErrorMessage(w, r, err, "Could not read versions.")
		return
	}
	rows.Close()
	result := map[string]any{"versions": versions}
	if len(versions) > 1 {
		seriesIDs := make([]string, 0, len(versions))
		for _, version := range versions {
			seriesIDs = append(seriesIDs, version.ID)
		}
		ids, _ := json.Marshal(seriesIDs)
		var seriesID, bookID string
		var page int
		var done bool
		err := s.store.DB().QueryRowContext(ctx, bookshelfVersionsLastReadQuery, string(ids), database.UserIDFromContext(ctx)).
			Scan(&seriesID, &bookID, &page, &done)
		if err == nil {
			result["lastRead"] = map[string]any{"seriesId": seriesID, "bookId": bookID, "page": page, "completed": done}
		}
	}
	writeJSON(w, 200, result)
}

func bookshelfVersionsQuery(libraryCount int, showNSFW, scoped bool) string {
	query := `
SELECT s.id,s.name,l.name,l.provider_type,s.books_count
FROM series_metadata gm
CROSS JOIN series s ON s.id=gm.series_id
JOIN libraries l ON l.id=s.library_id
WHERE gm.bgm_subject_id=?
 AND NOT (s.one_shot=1 OR (s.one_shot_override=1 AND s.books_count=1))
 AND l.enabled=1
 AND NOT EXISTS (SELECT 1 FROM union_layers ul WHERE ul.member_library_id=l.id)
 AND s.library_id IN ` + database.Placeholders(libraryCount)
	if !showNSFW {
		query += " AND +gm.is_nsfw=0"
	}
	if scoped {
		query += " AND s.library_id=?"
	}
	return query + `
ORDER BY s.books_count DESC, CASE WHEN l.provider_type='union' THEN 0 ELSE 1 END ASC,
 l.name COLLATE NOCASE ASC, s.name COLLATE NOCASE ASC, s.id ASC`
}

// Bind the version IDs as one JSON array and seek progress for each matching book.
const bookshelfVersionsLastReadQuery = `
SELECT b.series_id,b.id,coalesce(p.page,1),p.completed
FROM books b
CROSS JOIN book_read_progress p ON p.book_id=b.id
WHERE b.series_id IN (SELECT value FROM json_each(?)) AND p.user_id=?
ORDER BY p.updated_at DESC,b.id LIMIT 1`

func (s *Server) bookshelfContinueReading(w http.ResponseWriter, r *http.Request) {
	size := min(50, max(1, intQuery(r, "size", 8)))
	result, err := s.store.ReadingActivity(r.Context(), database.ReadingActivityQuery{
		InProgressOnly: true,
		MergeBangumi:   bookshelfMergeBangumi(r),
		Size:           size,
	})
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	type entry struct {
		bookshelfActivityGroup
		OtherInProgressCount int `json:"otherInProgressCount"`
	}
	content := make([]entry, 0, len(result.Groups))
	for _, group := range result.Groups {
		content = append(content, entry{bookshelfActivityGroupDTO(group), len(group.Books) - 1})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"content": content, "totalElements": result.TotalElements,
	})
}

func (s *Server) bookshelfHistory(w http.ResponseWriter, r *http.Request) {
	page := max(0, intQuery(r, "page", 0))
	size := min(100, max(1, intQuery(r, "size", 30)))
	result, err := s.store.ReadingActivity(r.Context(), database.ReadingActivityQuery{
		MergeBangumi: bookshelfMergeBangumi(r),
		Search:       r.URL.Query().Get("search"),
		TZOffset:     intQuery(r, "tz_offset", 0),
		Page:         page,
		Size:         size,
	})
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	type entry struct {
		bookshelfActivityGroup
		DayKey      string `json:"dayKey"`
		SeriesTitle any    `json:"seriesTitle"`
	}
	content := make([]entry, 0, len(result.Groups))
	for _, group := range result.Groups {
		dto := bookshelfActivityGroupDTO(group)
		content = append(content, entry{dto, group.DayKey, dto.Primary["seriesTitle"]})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"content": content, "page": page, "size": size,
		"totalElements": result.TotalElements, "totalBooks": result.TotalBooks,
		"totalPages": (result.TotalElements + int64(size) - 1) / int64(size),
	})
}

func bookshelfMergeBangumi(r *http.Request) bool {
	value := r.URL.Query().Get("merge_bangumi")
	return value == "1" || strings.EqualFold(value, "true")
}

type bookshelfActivityGroup struct {
	GroupKey        string           `json:"groupKey"`
	MergedByBangumi bool             `json:"mergedByBangumi"`
	BgmSubjectID    *int64           `json:"bgmSubjectId"`
	Primary         map[string]any   `json:"primary"`
	Others          []map[string]any `json:"others"`
}

func bookshelfActivityGroupDTO(group database.ReadingActivityGroup) bookshelfActivityGroup {
	bookDTO := func(item database.ReadingActivityBook) map[string]any {
		dto := bookDTOWithProgressAndMeta(item.Book, item.Series, item.Metadata, item.Progress, true, item.BookMetadata)
		if item.Metadata.BgmSubjectID != nil {
			dto["bgmSubjectId"] = *item.Metadata.BgmSubjectID
		}
		return dto
	}
	others := make([]map[string]any, 0, len(group.Books)-1)
	for _, book := range group.Books[1:] {
		others = append(others, bookDTO(book))
	}
	return bookshelfActivityGroup{
		GroupKey: group.GroupKey, MergedByBangumi: group.MergedByBangumi,
		BgmSubjectID: group.Books[0].Metadata.BgmSubjectID,
		Primary:      bookDTO(group.Books[0]), Others: others,
	}
}
