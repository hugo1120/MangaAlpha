package kobo

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/xJogger/fake-komga-115/internal/archive"
	"github.com/xJogger/fake-komga-115/internal/database"
)

type Service struct {
	store      *database.Store
	archive    *archive.Service
	Cache      *Cache
	Queue      *Queue
	UploadsDir string
}

func NewService(ctx context.Context, dataDir string, store *database.Store, archives *archive.Service) (*Service, error) {
	cache, err := NewCache(filepath.Join(dataDir, "kobo-cache"), store.Int64Setting(ctx, "kobo_cache_max_bytes", DefaultCacheMaxBytes))
	if err != nil {
		return nil, err
	}
	uploads := filepath.Join(dataDir, "kobo-uploads")
	if err := os.MkdirAll(uploads, 0o700); err != nil {
		return nil, err
	}
	queue := NewQueue(cache, store.Float64Setting(ctx, "kobo_convert_qps", DefaultConversionQPS))
	return &Service{store: store, archive: archives, Cache: cache, Queue: queue, UploadsDir: uploads}, nil
}

func (s *Service) Stop()                          { s.Queue.Stop() }
func (s *Service) Wait(ctx context.Context) error { return s.Queue.Wait(ctx) }
func (s *Service) Close()                         { s.Queue.Close() }

func (s *Service) deviceContext(ctx context.Context, deviceID string) (context.Context, database.KoboDevice, error) {
	device, err := s.store.KoboDeviceByID(ctx, deviceID)
	if err != nil {
		return nil, database.KoboDevice{}, err
	}
	user, err := s.store.UserByID(ctx, device.UserID)
	if err != nil {
		return nil, database.KoboDevice{}, err
	}
	if !user.Enabled {
		return nil, database.KoboDevice{}, sql.ErrNoRows
	}
	scope := user.Scope()
	if requested, ok := database.UserScopeFromContext(ctx); ok {
		scope.AllowNSFW = scope.AllowNSFW && requested.AllowNSFW
		scope.ShowNSFW = scope.ShowNSFW && requested.ShowNSFW
		// Preserve a narrower authenticated scope when the caller supplies one.
		if !requested.AllLibraries && !requested.IsAdmin {
			filtered := make([]string, 0, len(requested.AllowedLibraryIDs))
			for _, id := range requested.AllowedLibraryIDs {
				if scope.AllowsLibrary(id) {
					filtered = append(filtered, id)
				}
			}
			scope = intersectedScope(scope, filtered)
		}
		for id := range requested.HiddenLibraries {
			scope.HiddenLibraries[id] = struct{}{}
		}
	}
	return database.WithUserScope(ctx, scope), device, nil
}

// Build a scope with fresh library lookup state when restricting a whitelist.
func intersectedScope(scope database.UserScope, libraries []string) database.UserScope {
	return database.UserScope{UserID: scope.UserID, Username: scope.Username, AllowNSFW: scope.AllowNSFW,
		ShowNSFW: scope.ShowNSFW, AllowedLibraryIDs: libraries, HiddenLibraries: scope.HiddenLibraries}
}

func comicTitle(book database.Book) string {
	return strings.TrimSuffix(book.Name, filepath.Ext(book.Name))
}

func comicKey(book database.Book, device database.KoboDevice) CacheKey {
	revision := hashRevision(archive.BookVersion(book), comicTitle(book))
	return CacheKey{BookID: book.ID, ProfileHash: ProfileHash(device), Revision: revision}
}

func hashRevision(parts ...string) string {
	encoded, _ := json.Marshal(parts)
	hash := sha256.Sum256(encoded)
	return hex.EncodeToString(hash[:])
}

// EnqueueSyncedBooks queues only metadata-selected books. The job checks
// opt-in and visibility again immediately before opening the archive.
func (s *Service) EnqueueSyncedBooks(ctx context.Context, deviceID string) error {
	ctx, device, err := s.deviceContext(ctx, deviceID)
	if err != nil {
		return err
	}
	if _, err := ResolveModel(device); err != nil {
		return err
	}
	books, err := s.store.ListKoboSyncedBooksForDevice(ctx, deviceID)
	if err != nil {
		return err
	}
	for _, book := range books {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.Queue.Enqueue(s.comicJob(ctx, device, book, false)); err != nil {
			return err
		}
	}
	return nil
}

// EnsureComic serves an explicit download for a visible comic. The returned
// file is held in the shared cache and may be evicted by subsequent jobs.
func (s *Service) EnsureComic(ctx context.Context, deviceID, bookID string) (string, error) {
	ctx, device, err := s.deviceContext(ctx, deviceID)
	if err != nil {
		return "", err
	}
	book, err := s.store.BookByID(ctx, bookID)
	if err != nil {
		return "", err
	}
	if scope, _ := database.UserScopeFromContext(ctx); !scope.DisplaysLibrary(book.LibraryID) {
		return "", sql.ErrNoRows
	}
	return s.Queue.EnsureNow(ctx, s.comicJob(ctx, device, book, true))
}

func (s *Service) comicJob(ctx context.Context, device database.KoboDevice, book database.Book, explicit bool) Job {
	key := comicKey(book, device)
	scope, _ := database.UserScopeFromContext(ctx)
	return Job{Key: key, Convert: func(ctx context.Context, out io.Writer, wait func(context.Context) error) error {
		ctx = database.WithUserScope(ctx, scope)
		ctx, currentDevice, err := s.deviceContext(ctx, device.ID)
		if err != nil {
			return err
		}
		var currentBook database.Book
		if explicit {
			currentBook, err = s.store.BookByID(ctx, book.ID)
		} else {
			currentBook, err = s.store.KoboSyncedBookForDevice(ctx, device.ID, book.ID)
		}
		if err != nil {
			return err
		}
		if scope, _ := database.UserScopeFromContext(ctx); !scope.DisplaysLibrary(currentBook.LibraryID) {
			return sql.ErrNoRows
		}
		if comicKey(currentBook, currentDevice) != key {
			return errors.New("Kobo book or conversion profile changed")
		}
		model, err := ResolveModel(currentDevice)
		if err != nil {
			return err
		}
		source := func(ctx context.Context, beforePage func(context.Context) error, visit func(archive.ConversionPage) error) error {
			return s.archive.VisitConversionPages(ctx, currentBook, max(model.Width, model.Height), beforePage, visit)
		}
		var modified time.Time
		if currentBook.FileModifiedAt != nil {
			modified = *currentBook.FileModifiedAt
		}
		return ConvertComicToKepub(ctx, out, ComicMeta{ID: currentBook.ID, Title: comicTitle(currentBook), Modified: modified}, currentDevice, source, wait)
	}}
}

type SyncPlan struct {
	PreviousPoint string
	Books         []database.Book
	Uploads       []database.KoboUpload
	Changes       []database.KoboEntitlement
}

// PlanSync calculates a delta from the device's last committed state using
// metadata only. CommitKoboSync advances its checkpoint with the delivered
// changes. A stale checkpoint causes the commit to fail.
func (s *Service) PlanSync(ctx context.Context, deviceID string) (SyncPlan, error) {
	ctx, device, err := s.deviceContext(ctx, deviceID)
	if err != nil {
		return SyncPlan{}, err
	}
	books, err := s.store.ListKoboSyncedBooksForDevice(ctx, deviceID)
	if err != nil {
		return SyncPlan{}, err
	}
	uploads, err := s.store.ListKoboUploadsForDevice(ctx, deviceID)
	if err != nil {
		return SyncPlan{}, err
	}
	previous, err := s.store.ListKoboEntitlements(ctx, deviceID)
	if err != nil {
		return SyncPlan{}, err
	}
	desired := make([]database.KoboEntitlement, 0, len(books)+len(uploads))
	for _, b := range books {
		key := comicKey(b, device)
		desired = append(desired, database.KoboEntitlement{DeviceID: deviceID, ItemID: b.ID,
			ItemType: "comic", Revision: hashRevision(key.Revision, key.ProfileHash)})
	}
	for _, u := range uploads {
		// Reading state has its own lifecycle and does not replace a delivered EPUB.
		desired = append(desired, database.KoboEntitlement{DeviceID: deviceID, ItemID: u.ID, ItemType: "upload",
			Revision: hashRevision(u.Title, u.Authors, u.Summary, u.Language, u.FilePath, u.KepubPath, u.CoverPath)})
	}
	return SyncPlan{PreviousPoint: device.SyncPointJSON, Books: books, Uploads: uploads, Changes: diffEntitlements(previous, desired)}, nil
}

func diffEntitlements(previous, desired []database.KoboEntitlement) []database.KoboEntitlement {
	type itemKey struct{ kind, id string }
	old := make(map[itemKey]database.KoboEntitlement, len(previous))
	for _, e := range previous {
		old[itemKey{e.ItemType, e.ItemID}] = e
	}
	var changes []database.KoboEntitlement
	for _, e := range desired {
		key := itemKey{e.ItemType, e.ItemID}
		prev, exists := old[key]
		if !exists || prev.IsRemoved || prev.Revision != e.Revision {
			changes = append(changes, e)
		}
		delete(old, key)
	}
	for _, e := range old {
		if !e.IsRemoved {
			e.IsRemoved = true
			changes = append(changes, e)
		}
	}
	slices.SortFunc(changes, func(a, b database.KoboEntitlement) int {
		if n := strings.Compare(a.ItemType, b.ItemType); n != 0 {
			return n
		}
		return strings.Compare(a.ItemID, b.ItemID)
	})
	return changes
}
