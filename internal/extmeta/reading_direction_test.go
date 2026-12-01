package extmeta

import (
	"testing"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestMergeSeriesReadingDirectionPrefersExplicit(t *testing.T) {
	inferred := database.ScrapedMetadata{ReadingDirection: "RIGHT_TO_LEFT", ReadingDirectionInferred: true}
	explicit := database.ScrapedMetadata{ReadingDirection: "WEBTOON"}
	for _, order := range [][]database.ScrapedMetadata{{inferred, explicit}, {explicit, inferred}} {
		var merged database.ScrapedMetadata
		for _, metadata := range order {
			mergeSeriesFields(&merged, metadata)
		}
		mergeSeriesFields(&merged, database.ScrapedMetadata{})
		mergeSeriesFields(&merged, database.ScrapedMetadata{ReadingDirection: "LEFT_TO_RIGHT"})
		if merged.ReadingDirection != explicit.ReadingDirection || merged.ReadingDirectionInferred {
			t.Fatalf("merged direction = %q, inferred = %v", merged.ReadingDirection, merged.ReadingDirectionInferred)
		}
	}
}
