package database

import "testing"

func TestNormalizeReadingDirection(t *testing.T) {
	for input, want := range map[string]string{
		"": "", "  ": "", "diagonal": "", "left_to_right": "LEFT_TO_RIGHT",
		" right_to_left ": "RIGHT_TO_LEFT", "vertical": "VERTICAL", "webtoon": "WEBTOON",
	} {
		if got := normalizeReadingDirection(input); got != want {
			t.Errorf("normalizeReadingDirection(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestInferReadingDirection(t *testing.T) {
	for _, tc := range []struct {
		name                      string
		tags, genres              []string
		original, title, language string
		want                      string
	}{
		{name: "strip beats origin", tags: []string{"日本漫画", "美漫"}, genres: []string{"Digital LONG-STRIP"}, language: "ja", want: "WEBTOON"},
		{name: "traditional Chinese strip", tags: []string{"韓漫"}, want: "WEBTOON"},
		{name: "Japanese language", language: " JPN ", want: "RIGHT_TO_LEFT"},
		{name: "Japanese genre", genres: []string{"日本漫畫"}, language: "en", want: "RIGHT_TO_LEFT"},
		{name: "manga tag", tags: []string{"Manga"}, want: "RIGHT_TO_LEFT"},
		{name: "kana original", original: "コミックス", title: "漫画", want: "RIGHT_TO_LEFT"},
		{name: "kana display fallback", title: "ひらがな", want: "RIGHT_TO_LEFT"},
		{name: "Western beats generic manga and localized title", tags: []string{"Manga", "FRANCO-BELGIAN comics"}, original: "コミック", want: "LEFT_TO_RIGHT"},
		{name: "mainland Chinese", genres: []string{"中國大陸"}, want: "LEFT_TO_RIGHT"},
		{name: "Western language", language: "de", want: "LEFT_TO_RIGHT"},
		{name: "conflicting origins", tags: []string{"日漫", "歐美漫畫"}},
		{name: "generic Chinese", tags: []string{"漫画"}, title: "星空", language: "zh"},
		{name: "no evidence", title: "Comics"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := InferReadingDirection(tc.tags, tc.genres, tc.original, tc.title, tc.language); got != tc.want {
				t.Errorf("direction = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestApplySeriesReadingDirection(t *testing.T) {
	for _, tc := range []struct {
		name, current, incoming, want string
		locked, inferred              bool
	}{
		{name: "inference fills unset", incoming: "RIGHT_TO_LEFT", want: "RIGHT_TO_LEFT", inferred: true},
		{name: "inference preserves explicit", current: "VERTICAL", incoming: "RIGHT_TO_LEFT", want: "VERTICAL", inferred: true},
		{name: "explicit fills unset", incoming: "WEBTOON", want: "WEBTOON"},
		{name: "explicit replaces unlocked", current: "RIGHT_TO_LEFT", incoming: "LEFT_TO_RIGHT", want: "LEFT_TO_RIGHT"},
		{name: "locked unset stays unset", incoming: "RIGHT_TO_LEFT", locked: true},
		{name: "empty preserves explicit", current: "VERTICAL", want: "VERTICAL"},
		{name: "invalid preserves explicit", current: "VERTICAL", incoming: "diagonal", want: "VERTICAL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			initial := SeriesMetadata{ReadingDirection: tc.current, ReadingDirLock: tc.locked}
			changed := applySeriesFields(&initial, ScrapedMetadata{
				ReadingDirection: tc.incoming, ReadingDirectionInferred: tc.inferred,
			}, false)
			if initial.ReadingDirection != tc.want || changed != (tc.current != tc.want) {
				t.Errorf("direction = %q, changed = %v, want %q", initial.ReadingDirection, changed, tc.want)
			}
		})
	}
}

func TestComicInfoReadingDirectionReplacesInference(t *testing.T) {
	ctx := t.Context()
	store := openR1AStore(t)
	r1aLibrary(t, store, "catalog", true)
	seedV33Book(t, store, "catalog", "work", "volume")
	series := Series{ID: "work"}
	inferred := ScrapedMetadata{SubjectID: 42, ReadingDirection: "RIGHT_TO_LEFT", ReadingDirectionInferred: true}
	if _, err := store.ApplyScrapedMetadata(ctx, series, inferred); err != nil {
		t.Fatal(err)
	}
	if err := store.BackfillSeriesMetadataFromComicInfo(ctx, series.ID, SeriesComicInfoBackfill{ReadingDirection: "LEFT_TO_RIGHT"}); err != nil {
		t.Fatal(err)
	}
	if err := store.BackfillSeriesMetadataFromComicInfo(ctx, series.ID, SeriesComicInfoBackfill{ReadingDirection: "VERTICAL"}); err != nil {
		t.Fatal(err)
	}
	current, err := store.ApplyScrapedMetadata(ctx, series, inferred)
	if err != nil || current.ReadingDirection != "LEFT_TO_RIGHT" || current.readingDirectionInferred {
		t.Fatalf("ComicInfo direction = %q, inferred = %v, err = %v", current.ReadingDirection, current.readingDirectionInferred, err)
	}
}

func TestRematchSeriesReadingDirection(t *testing.T) {
	for _, tc := range []struct {
		name, incoming, want string
		locked, chain        bool
	}{
		{name: "chain replaces unlocked", chain: true, incoming: "WEBTOON", want: "WEBTOON"},
		{name: "chain preserves locked", chain: true, locked: true, incoming: "WEBTOON", want: "RIGHT_TO_LEFT"},
		{name: "chain clears missing direction", chain: true},
		{name: "subject rebind replaces unlocked", incoming: "WEBTOON", want: "WEBTOON"},
		{name: "subject rebind preserves locked", locked: true, incoming: "WEBTOON", want: "RIGHT_TO_LEFT"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			store := openR1AStore(t)
			r1aLibrary(t, store, "catalog", true)
			seedV33Book(t, store, "catalog", "work", "volume")
			series := Series{ID: "work"}
			if _, err := store.ApplyScrapedMetadata(ctx, series, ScrapedMetadata{
				SubjectID: 42, ReadingDirection: "RIGHT_TO_LEFT", ReadingDirectionInferred: true,
			}); err != nil {
				t.Fatal(err)
			}
			if tc.locked {
				if _, err := store.PatchSeriesMetadata(ctx, series, SeriesMetadataPatch{ReadingDirLock: &tc.locked}); err != nil {
					t.Fatal(err)
				}
			}
			incoming := ScrapedMetadata{SubjectID: 43, ReadingDirection: tc.incoming, ReadingDirectionInferred: tc.incoming != ""}
			if tc.chain {
				_, _, err := store.ApplyMetadataChain(ctx, series, ChainSeriesMatch{Metadata: incoming, Replace: true})
				if err != nil {
					t.Fatal(err)
				}
			} else if _, err := store.ApplyScrapedMetadata(ctx, series, incoming); err != nil {
				t.Fatal(err)
			}
			got, err := store.SeriesMetadataByID(ctx, series)
			if err != nil {
				t.Fatal(err)
			}
			if got.BgmSubjectID == nil || *got.BgmSubjectID != incoming.SubjectID {
				t.Fatalf("new subject %d was not bound", incoming.SubjectID)
			}
			if got.ReadingDirection != tc.want || got.ReadingDirLock != tc.locked || got.readingDirectionInferred != (tc.want != "") {
				t.Fatalf("direction = %q, locked = %v, inferred = %v", got.ReadingDirection, got.ReadingDirLock, got.readingDirectionInferred)
			}
		})
	}
}
