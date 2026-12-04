package extmeta

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"os"
	"path/filepath"

	"github.com/xJogger/fake-komga-115/internal/database"
)

const (
	defaultGalleryDictionaryID       = database.DefaultGalleryDictionarySourceKey
	defaultGalleryDictionaryAsset    = "db.text.json.gz"
	defaultGalleryDictionaryDownload = "https://github.com/EhTagTranslation/Database/releases/latest/download/" + defaultGalleryDictionaryAsset
	defaultGalleryDictionaryRelease  = "https://api.github.com/repos/EhTagTranslation/Database/releases/latest"
	MaxTagDictionaryUploadBytes      = maxTagDictBytes + 1<<20
)

// ensureGalleryDictionaryLocked reuses a configured dictionary or attaches the community default.
func (m *Manager) ensureGalleryDictionaryLocked(ctx context.Context, src database.MetadataSource, explicit bool) (database.MetadataSource, database.MetadataSource, error) {
	if src.SchemaType != SchemaGalleryV1 {
		return src, database.MetadataSource{}, ErrInvalidConfig
	}
	if !explicit && src.TagDisplayMode == string(ModeRaw) && src.TagDictSourceID == "" {
		return src, database.MetadataSource{}, nil
	}

	var dict database.MetadataSource
	if src.TagDictSourceID != "" {
		existing, err := m.store.GetMetadataSource(ctx, src.TagDictSourceID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return src, dict, err
		}
		if existing.Kind == KindTagDictionary {
			dict = existing
		}
	}
	if dict.ID == "" && !explicit && src.TagDisplayMode == string(ModeRaw) {
		return src, dict, nil
	}
	var err error
	if dict.ID == "" {
		dictionaries, err := m.store.ListMetadataSources(ctx, KindTagDictionary)
		if err != nil {
			return src, dict, err
		}
		for _, item := range dictionaries {
			if item.Ready && m.dictionaries[item.ID] != nil &&
				(item.SchemaType == "" || item.SchemaType == SchemaTagTranslationTextV1) {
				dict = item
				break
			}
			if item.SourceKey == defaultGalleryDictionaryID || dict.ID == "" {
				dict = item
			}
		}
		if dict.ID == "" {
			dict, err = m.store.UpsertMetadataSource(ctx, database.MetadataSource{
				SourceKey: defaultGalleryDictionaryID, Name: "EH 中文标签词典",
				Kind: KindTagDictionary, SchemaType: SchemaTagTranslationTextV1,
				DownloadURL: defaultGalleryDictionaryDownload, ReleaseAPIURL: defaultGalleryDictionaryRelease,
				AssetName: defaultGalleryDictionaryAsset, Compression: "gzip", AutoUpdate: "weekly",
				Enabled: src.Enabled || explicit,
			})
			if err != nil {
				return src, dict, err
			}
		}
	}
	if src.TagDictSourceID != dict.ID {
		src.TagDictSourceID = dict.ID
		src, err = m.store.UpsertMetadataSource(ctx, src)
		if err != nil {
			return src, dict, err
		}
	}
	if !dict.Enabled && (src.Enabled || explicit) {
		enabled := true
		dict, err = m.store.UpdateMetadataSourceSyncState(ctx, dict.ID, database.MetadataSourceSyncState{Enabled: &enabled})
	}
	return src, dict, err
}

func (m *Manager) configureGalleryDictionaryLocked(ctx context.Context, src database.MetadataSource, download bool) database.MetadataSource {
	if src.SchemaType != SchemaGalleryV1 {
		return src
	}
	saved, dict, err := m.ensureGalleryDictionaryLocked(ctx, src, false)
	if err != nil {
		if m.logger != nil && ctx.Err() == nil {
			m.logger.Warn("gallery tag dictionary setup will be available for retry", "sourceId", src.ID, "error", DescribeError(err))
		}
		return src
	}
	if download && src.TagDisplayMode != string(ModeRaw) && dict.Enabled && !dict.Ready && dict.LastCheckedAt == "" &&
		(src.TagDictSourceID == "" || dict.SourceKey == defaultGalleryDictionaryID) {
		_, _ = m.startSourceSyncLocked(ctx, dict, false, false)
	}
	return saved
}

func (m *Manager) prepareGalleryDictionary(ctx context.Context, id string, download bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	if src, err := m.store.GetMetadataSource(ctx, id); err == nil && !m.activeSync[id] {
		m.configureGalleryDictionaryLocked(ctx, src, download)
	}
}

// startGalleryDictionarySync also returns the current run when a dictionary is shared
// with a gallery whose synchronization is already checking it.
func (m *Manager) startGalleryDictionarySync(ctx context.Context, id string, force, linked bool) (SyncRun, <-chan struct{}, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return SyncRun{}, nil, ErrUnavailable
	}
	gallery, err := m.store.GetMetadataSource(ctx, id)
	if err != nil {
		return SyncRun{}, nil, err
	}
	if linked && gallery.TagDisplayMode == string(ModeRaw) && gallery.TagDictSourceID == "" {
		return SyncRun{}, nil, nil
	}
	_, dict, err := m.ensureGalleryDictionaryLocked(ctx, gallery, true)
	if err != nil {
		return SyncRun{}, nil, err
	}
	if work, ok := m.sourceSyncWork[dict.ID]; ok {
		return work.run, work.done, nil
	}
	run, err := m.startSourceSyncLocked(ctx, dict, force, false)
	return run, m.sourceSyncWork[dict.ID].done, err
}

func (m *Manager) StartGalleryDictionarySync(ctx context.Context, id string, force bool) (SyncRun, error) {
	if err := checkAdmin(ctx); err != nil {
		return SyncRun{}, err
	}
	run, _, err := m.startGalleryDictionarySync(ctx, id, force, false)
	return run, err
}

func (m *Manager) exclusiveGalleryDictionary(ctx context.Context, src database.MetadataSource) (database.MetadataSource, error) {
	if src.SchemaType != SchemaGalleryV1 || src.TagDictSourceID == "" {
		return database.MetadataSource{}, nil
	}
	sources, err := m.store.ListMetadataSources(ctx, "")
	if err != nil {
		return database.MetadataSource{}, err
	}
	var dict database.MetadataSource
	for _, item := range sources {
		if item.ID != src.ID && item.TagDictSourceID == src.TagDictSourceID {
			return database.MetadataSource{}, nil
		}
		if src.OwnsGalleryDictionary(item) {
			dict = item
		}
	}
	return dict, nil
}

// UploadGalleryDictionary validates JSON or gzip before publishing it and replacing the live dictionary.
func (m *Manager) UploadGalleryDictionary(ctx context.Context, galleryID string, reader io.Reader) (database.MetadataSource, error) {
	if err := checkAdmin(ctx); err != nil {
		return database.MetadataSource{}, err
	}
	if reader == nil {
		return database.MetadataSource{}, ErrInvalidConfig
	}
	staging, err := os.MkdirTemp(m.root, ".tag-upload-")
	if err != nil {
		return database.MetadataSource{}, err
	}
	defer os.RemoveAll(staging)

	path := filepath.Join(staging, "dictionary")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return database.MetadataSource{}, err
	}
	dict, parseErr := ParseTagDictionary(io.TeeReader(io.LimitReader(reader, MaxTagDictionaryUploadBytes+1), file))
	info, statErr := file.Stat()
	if err := errors.Join(statErr, file.Close()); err != nil {
		return database.MetadataSource{}, err
	}
	if parseErr != nil || dict.Len() == 0 || info.Size() > MaxTagDictionaryUploadBytes {
		return database.MetadataSource{}, errors.Join(ErrInvalidConfig, parseErr)
	}

	src, err := m.reserveGalleryDictionaryUpload(ctx, galleryID)
	if err != nil {
		return database.MetadataSource{}, err
	}
	defer func() {
		m.mu.Lock()
		delete(m.activeSync, galleryID)
		delete(m.activeSync, src.ID)
		m.mu.Unlock()
		m.wg.Done()
	}()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(m.ctx, cancel)
	defer stop()

	now, count, size, enabled, empty := timestamp(), int64(dict.Len()), info.Size(), true, ""
	state := database.MetadataSourceSyncState{
		Ready: &enabled, Enabled: &enabled, LastUpdatedAt: &now, LastCheckedAt: &now, LastError: &empty,
		EntryCount: &count, FileSize: &size, LocalSHA256: &empty,
		RemoteETag: &empty, RemoteLastMod: &empty, RemoteUpdatedAt: &empty,
	}
	if err := m.publishSync(ctx, src, staging, state, map[string]string{m.dictionaryPath(src.ID): path}, dict, nil); err != nil {
		return database.MetadataSource{}, err
	}
	return m.store.GetMetadataSource(ctx, src.ID)
}

func (m *Manager) reserveGalleryDictionaryUpload(ctx context.Context, id string) (database.MetadataSource, error) {
	for {
		m.mu.Lock()
		if m.closed || m.activeSync[id] {
			m.mu.Unlock()
			return database.MetadataSource{}, ErrBusy
		}
		gallery, err := m.store.GetMetadataSource(ctx, id)
		if err != nil {
			m.mu.Unlock()
			return database.MetadataSource{}, err
		}
		_, dict, err := m.ensureGalleryDictionaryLocked(ctx, gallery, true)
		if err != nil {
			m.mu.Unlock()
			return dict, err
		}
		if work, ok := m.sourceSyncWork[dict.ID]; ok {
			work.cancel()
			m.mu.Unlock()
			select {
			case <-work.done:
				continue
			case <-ctx.Done():
				return dict, ctx.Err()
			}
		}
		if m.activeSync[dict.ID] {
			m.mu.Unlock()
			return dict, ErrBusy
		}
		m.activeSync[id], m.activeSync[dict.ID] = true, true
		m.wg.Add(1)
		m.mu.Unlock()
		return dict, nil
	}
}
