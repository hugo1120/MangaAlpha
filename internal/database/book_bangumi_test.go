package database

import (
	"errors"
	"testing"
)

func TestPatchSeriesMetadataDemotesAutomaticNSFWVolumes(t *testing.T) {
	for _, lock := range []bool{false, true} {
		name := "unlocked"
		if lock {
			name = "locked"
		}
		t.Run(name, func(t *testing.T) {
			s := openR1AStore(t)
			ctx := t.Context()
			r1aLibrary(t, s, "catalog", true)
			seedV33Book(t, s, "catalog", "work", "restricted")
			seedV33Book(t, s, "catalog", "work", "general")
			r1aExec(t, s, `
INSERT INTO series_metadata(series_id,bgm_subject_id,is_nsfw,updated_at) VALUES ('work',100,1,'');
INSERT INTO book_metadata(book_id,title,summary,summary_lock,release_date,isbn,bgm_subject_id,bgm_is_nsfw,bgm_cover_url,bgm_cover_path,match_origin,ext_source_id,ext_entry_id,custom_cover_path)
VALUES ('restricted','Adult projection','Locked summary',1,'2020-01-01','fixture-isbn',101,1,'https://covers.example/adult','old.jpg','auto','external','entry','custom.jpg'),
       ('general','General projection','',0,'','',102,0,'https://covers.example/general','','auto','','','');
INSERT INTO book_source_bindings(book_id,source_id,entry_id,match_origin,updated_at) VALUES
 ('restricted','bangumi','101','auto',''), ('restricted','external','entry','auto',''), ('general','bangumi','102','auto','');
INSERT INTO book_cover_candidates(book_id,source_id,entry_id,cover_kind,cover_ref,is_nsfw,updated_at) VALUES
 ('restricted','bangumi','101','bangumi','https://covers.example/adult',1,''),
 ('restricted','external','entry','http_url','https://covers.example/external',0,''),
 ('general','bangumi','102','bangumi','https://covers.example/general',0,'');
`)
			series, err := s.SeriesByIDAny(ctx, "work", false)
			if err != nil {
				t.Fatal(err)
			}
			safe := false
			meta, err := s.PatchSeriesMetadata(ctx, series, SeriesMetadataPatch{IsNSFW: &safe, NSFWLock: &lock})
			if err != nil || meta.IsNSFW || meta.NSFWLock != lock {
				t.Fatalf("series = %+v, err = %v", meta, err)
			}
			bm, _, err := s.BookMetadataByID(ctx, "restricted")
			if err != nil || bm.BgmSubjectID != 0 || bm.BgmIsNSFW || bm.BgmCoverURL != "" || bm.BgmCoverPath != "" ||
				bm.Title != "" || bm.ReleaseDate != "" || bm.ISBN != "" || bm.Summary != "Locked summary" || !bm.SummaryLock ||
				bm.ExtEntryID != "entry" || bm.CustomCoverPath != "custom.jpg" {
				t.Fatalf("cleaned book = %+v, err = %v", bm, err)
			}
			bindings, err := s.ListBookSourceBindings(ctx, "restricted")
			if err != nil || len(bindings) != 1 || bindings[0].SourceID != "external" {
				t.Fatalf("remaining bindings = %+v, err = %v", bindings, err)
			}
			covers, err := s.ListBookCoverCandidates(ctx, "restricted")
			if err != nil || len(covers) != 1 || covers[0].SourceID != "external" {
				t.Fatalf("remaining covers = %+v, err = %v", covers, err)
			}
			general, _, err := s.BookMetadataByID(ctx, "general")
			if err != nil || general.BgmSubjectID != 102 || general.Title != "General projection" {
				t.Fatalf("general volume changed = %+v, err = %v", general, err)
			}
		})
	}
}

func TestPatchSeriesMetadataConflictsWithExplicitNSFWVolume(t *testing.T) {
	for _, origin := range []string{"manual", "agent"} {
		t.Run(origin, func(t *testing.T) {
			s := openR1AStore(t)
			ctx := t.Context()
			r1aLibrary(t, s, "catalog", true)
			seedV33Book(t, s, "catalog", "work", "explicit")
			seedV33Book(t, s, "catalog", "work", "automatic")
			r1aExec(t, s, `
INSERT INTO series_metadata(series_id,bgm_subject_id,is_nsfw,updated_at) VALUES ('work',100,1,'');
INSERT INTO book_metadata(book_id,bgm_subject_id,bgm_is_nsfw,match_origin) VALUES
 ('explicit',101,1,?), ('automatic',102,1,'auto');
`, origin)
			series, err := s.SeriesByIDAny(ctx, "work", false)
			if err != nil {
				t.Fatal(err)
			}
			safe, lock := false, true
			if _, err := s.PatchSeriesMetadata(ctx, series, SeriesMetadataPatch{IsNSFW: &safe, NSFWLock: &lock}); !errors.Is(err, ErrBookBangumiNSFWConflict) {
				t.Fatalf("expected NSFW conflict, got %v", err)
			}
			meta, err := s.SeriesMetadataByID(ctx, series)
			if err != nil || !meta.IsNSFW || meta.NSFWLock {
				t.Fatalf("classification changed despite conflict = %+v, err = %v", meta, err)
			}
			automatic, _, err := s.BookMetadataByID(ctx, "automatic")
			if err != nil || automatic.BgmSubjectID != 102 {
				t.Fatalf("automatic binding changed despite conflict = %+v, err = %v", automatic, err)
			}
		})
	}
}

func TestBookBangumiSourceRankSkipsDisabledBuiltin(t *testing.T) {
	s := openR1AStore(t)
	ctx := t.Context()
	r1aLibrary(t, s, "catalog", true)
	seedV33Book(t, s, "catalog", "work", "book")
	for _, source := range []MetadataSource{
		{ID: "bangumi", Kind: "bangumi_archive", Name: "Built-in"},
		{ID: "other-archive", Kind: "bangumi_archive", Name: "Other", Enabled: true, Ready: true},
	} {
		if _, err := s.UpsertMetadataSource(ctx, source); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SetLibraryMetadataSources(ctx, "catalog", []string{"bangumi", "other-archive"}); err != nil {
		t.Fatal(err)
	}
	r1aExec(t, s, `INSERT INTO series_metadata(series_id,bgm_subject_id,updated_at) VALUES ('work',100,'')`)
	book, err := s.BookByID(ctx, "book")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetBookBangumiBinding(ctx, book, 100, BookScrapedMetadata{BgmSubjectID: 101, BgmCoverURL: "https://covers.example/volume", MatchOrigin: "manual"}); err != nil {
		t.Fatal(err)
	}
	candidates, err := s.ListBookCoverCandidates(ctx, book.ID)
	if err != nil || len(candidates) != 1 || candidates[0].SourceID != "other-archive" || candidates[0].RankOrder != 1 {
		t.Fatalf("candidates = %+v, err = %v", candidates, err)
	}
}
