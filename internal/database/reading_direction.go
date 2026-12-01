package database

import (
	"strings"
	"unicode"
)

// InferReadingDirection uses only catalog metadata. Uncertain works use the
// reader's default, and vertical strip tags take precedence over origin tags.
func InferReadingDirection(tags, genres []string, originalTitle, title, language string) string {
	var japanese, westernOrChinese, manga bool
	for _, signals := range [][]string{tags, genres} {
		for _, signal := range signals {
			signal = strings.ToLower(signal)
			if containsReadingDirectionSignal(signal, "条漫", "條漫", "长条", "長條", "条带", "條帶",
				"webtoon", "long strip", "long-strip", "scroll comic", "웹툰", "韩漫", "韓漫") {
				return "WEBTOON"
			}
			japanese = japanese || containsReadingDirectionSignal(signal, "日漫", "日本")
			westernOrChinese = westernOrChinese || containsReadingDirectionSignal(signal,
				"美漫", "欧美", "歐美", "美国", "美國", "法漫", "法国", "法國", "欧洲", "歐洲",
				"国漫", "國漫", "中国漫画", "中國漫畫", "中国大陆", "中國大陸",
				"american comic", "franco-belgian", "bande dessinée")
			manga = manga || strings.Contains(signal, "manga")
		}
	}

	var westernLanguage bool
	switch strings.ToLower(strings.TrimSpace(language)) {
	case "ja", "jp", "jpn":
		japanese = true
	case "en", "fr", "de", "es", "it":
		westernLanguage = true
	}
	if westernOrChinese {
		if japanese {
			return ""
		}
		return "LEFT_TO_RIGHT"
	}
	if strings.TrimSpace(originalTitle) == "" {
		originalTitle = title
	}
	hasKana := strings.ContainsFunc(originalTitle, func(r rune) bool {
		return r >= '\u3040' && r <= '\u30ff' && unicode.In(r, unicode.Hiragana, unicode.Katakana)
	})
	switch {
	case japanese || hasKana || (manga && !westernLanguage):
		return "RIGHT_TO_LEFT"
	case westernLanguage:
		return "LEFT_TO_RIGHT"
	default:
		return ""
	}
}

func containsReadingDirectionSignal(value string, signals ...string) bool {
	for _, signal := range signals {
		if strings.Contains(value, signal) {
			return true
		}
	}
	return false
}
