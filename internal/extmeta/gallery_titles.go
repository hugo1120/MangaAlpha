package extmeta

import (
	"regexp"
	"strings"
	"unicode"

	"github.com/xJogger/fake-komga-115/internal/database"
)

var (
	galleryTitleCredit   = regexp.MustCompile(`^(?:\[[^\[\]]*\]|【[^【】]*】|［[^［］]*］)`)
	galleryTitleEvent    = regexp.MustCompile(`(?i)^[（(]\s*(?:c\s*[0-9]+|comiket|comic\s*market|comic\s*1|comitia|comic\s*city|sunshine\s*creation|コミケ|コミックマーケット|コミティア|例大祭|紅楼夢|紅樓夢|砲雷撃戦|歌姫庭園)[^()（）]*[)）]`)
	galleryTitleTail     = regexp.MustCompile(`(?:\[([^\[\]]*)\]|【([^【】]*)】|［([^［］]*)］)$`)
	galleryChineseMarker = regexp.MustCompile(`(?i)(?:[\[【［]\s*(?:chinese\b|中国翻訳|中国翻译|中國翻譯|中国語|中國語|中文|中译|中譯)|汉化|漢化)`)
	galleryTitleEdition  = regexp.MustCompile(`(?i)^(?:digital|decensored|uncensored|censored|ongoing|complete[d]?|revised|raw|english|japanese|korean|translated|dl\s*版|無修正|无修正|修正版|电子版|電子版|漢化版|汉化版)(?:\s|$)`)
	galleryTitleVolume   = regexp.MustCompile(`(?i)^(?:[0-9]|第[\p{N}一二三四五六七八九十]+|vol(?:\b|[0-9])|ch(?:\b|[0-9])|chapter\b|part\b|前[編篇]|中[編篇]|後[編篇]|后[编篇]|番外|外[伝傳传]|[上下][巻卷冊册]|bonus\b|extra\b|omake\b|[~～])`)
)

func hanWithoutKana(value string) bool {
	hasHan := false
	for _, r := range value {
		if unicode.In(r, unicode.Hiragana, unicode.Katakana) {
			return false
		}
		hasHan = hasHan || unicode.Is(unicode.Han, r)
	}
	return hasHan
}

func stripGalleryCredits(raw string) string {
	title := strings.TrimSpace(raw)
	var fallback string
	for {
		credit := galleryTitleCredit.FindString(title)
		if credit == "" {
			credit = galleryTitleEvent.FindString(title)
		}
		if credit == "" {
			break
		}
		if inner := strings.TrimSpace(strings.Trim(credit, "[]【】［］()（）")); inner != "" &&
			!galleryChineseMarker.MatchString(credit) && !galleryTitleEdition.MatchString(inner) {
			fallback = inner
		}
		title = strings.TrimSpace(strings.TrimPrefix(title, credit))
	}
	return firstNonEmpty(title, fallback, raw)
}

func cleanGalleryDisplayTitle(raw string) string {
	title := stripGalleryCredits(raw)
	// An unlabelled suffix can be a subtitle or a group name. Strip it only
	// when an adjacent language marker identifies the trailing release credits.
	end, pending := title, false
	for {
		tail := galleryTitleTail.FindStringSubmatch(end)
		if tail == nil {
			break
		}
		label := firstNonEmpty(tail[1:]...)
		before := strings.TrimSpace(strings.TrimSuffix(end, tail[0]))
		if before == "" || galleryTitleVolume.MatchString(label) {
			break
		}
		switch {
		case galleryChineseMarker.MatchString(tail[0]), isGalleryLanguageLabel(label):
			title, pending = before, false
		case galleryTitleEdition.MatchString(label):
			if !pending {
				title = before
			}
		default:
			pending = true
		}
		end = before
	}
	parts := strings.FieldsFunc(title, func(r rune) bool { return r == '|' || r == '｜' })
	for _, part := range parts {
		if hanWithoutKana(part) {
			return strings.TrimSpace(part)
		}
	}
	if len(parts) > 1 {
		return strings.TrimSpace(firstNonEmpty(parts...))
	}
	return strings.TrimSpace(title)
}

func isGalleryLanguageLabel(label string) bool {
	switch strings.ToLower(label) {
	case "english", "japanese", "korean", "translated":
		return true
	}
	return false
}

func galleryHasChineseMarker(title, jpn string) bool {
	return galleryChineseMarker.MatchString(title) || galleryChineseMarker.MatchString(jpn)
}

func galleryHasChineseTag(tags []string) bool {
	for _, tag := range tags {
		if strings.EqualFold(strings.TrimSpace(tag), "language:chinese") {
			return true
		}
	}
	return false
}

func galleryDisplayTitles(mode, localName, rawTitle, rawJPN string, chineseTag bool) (string, []database.AlternateTitle) {
	var title, projected string
	switch mode {
	case "jpn_raw":
		title = firstNonEmpty(rawJPN, rawTitle)
	case "en_raw":
		title = firstNonEmpty(rawTitle, rawJPN)
	default:
		cleanTitle, cleanJPN := cleanGalleryDisplayTitle(rawTitle), cleanGalleryDisplayTitle(rawJPN)
		chinese := chineseTag || galleryHasChineseMarker(rawTitle, rawJPN)
		switch {
		case hanWithoutKana(cleanJPN):
			title = cleanJPN
		case hanWithoutKana(cleanTitle):
			title = cleanTitle
		default:
			title = firstNonEmpty(cleanJPN, cleanTitle)
		}
		if !chinese && !hanWithoutKana(title) && hanWithoutKana(stripGalleryCredits(localName)) {
			projected, title = title, strings.TrimSpace(localName)
		}
	}
	var aliases []database.AlternateTitle
	for _, alt := range []database.AlternateTitle{
		{Label: "主标题原文", Title: rawTitle},
		{Label: "副标题原文", Title: rawJPN},
		{Title: projected},
	} {
		if strings.TrimSpace(alt.Title) != "" && alt.Title != title {
			aliases = mergeGalleryAliases(aliases, []database.AlternateTitle{alt})
		}
	}
	return title, aliases
}

func mergeGalleryAliases(existing, additional []database.AlternateTitle) []database.AlternateTitle {
	for _, alt := range additional {
		duplicate := false
		for _, item := range existing {
			if item.Title == alt.Title {
				duplicate = true
				break
			}
		}
		if !duplicate {
			existing = append(existing, alt)
		}
	}
	return existing
}
