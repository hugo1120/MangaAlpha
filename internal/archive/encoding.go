package archive

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

func decodeArchiveEntryName(raw string) string {
	if utf8.ValidString(raw) {
		return raw
	}

	// Decode the full name before interpreting path separators. In Big5 and
	// Shift-JIS a backslash byte can be part of a character.
	firstNonASCII := 0
	for raw[firstNonASCII] < utf8.RuneSelf {
		firstNonASCII++
	}
	var best string
	var bestScore int
	for _, codec := range []encoding.Encoding{simplifiedchinese.GBK, traditionalchinese.Big5, japanese.ShiftJIS} {
		name, err := codec.NewDecoder().String(raw)
		if err != nil || strings.ContainsRune(name, utf8.RuneError) {
			continue
		}
		score := 2 * archiveEntryNameScore(name)
		// Break ties using common Big5 trail bytes and Shift-JIS lead bytes.
		switch codec {
		case traditionalchinese.Big5:
			if strings.Count(name, "\\") < strings.Count(raw, "\\") {
				score++
			}
		case japanese.ShiftJIS:
			if lead := raw[firstNonASCII]; lead >= 0x81 && lead <= 0x9f {
				score++
			}
		}
		if best == "" || score > bestScore {
			best, bestScore = name, score
		}
	}
	if best != "" {
		return best
	}
	if name, err := simplifiedchinese.GB18030.NewDecoder().String(raw); err == nil && !strings.ContainsRune(name, utf8.RuneError) {
		return name
	}
	return strings.ToValidUTF8(raw, "\ufffd")
}

func archiveEntryNameScore(name string) int {
	score := 0
	for _, r := range name {
		switch {
		case unicode.IsControl(r):
			score -= 4
		case r < utf8.RuneSelf:
			// ASCII letters, digits and path punctuation are common to every encoding.
		case r >= '｡' && r <= 'ﾟ':
			// Decoding Chinese double-byte text as Shift-JIS often produces half-width kana.
			score--
		case r == 'ー' || unicode.In(r, unicode.Hiragana, unicode.Katakana):
			score += 3
		case unicode.Is(unicode.Han, r):
			score += 2
		case unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsDigit(r):
		default:
			score--
		}
	}
	return score
}

func sameArchiveEntryName(rawName, indexedName string) bool {
	if rawName == indexedName {
		return true
	}
	if utf8.ValidString(rawName) || !utf8.ValidString(indexedName) {
		return false
	}
	if strings.ContainsRune(indexedName, utf8.RuneError) &&
		(sameJSONArchiveEntryName(rawName, indexedName) || strings.ToValidUTF8(rawName, "\ufffd") == indexedName) {
		return true
	}
	return decodeArchiveEntryName(rawName) == indexedName
}

// encoding/json replaces each invalid byte with U+FFFD when marshaling a string.
// ToValidUTF8 instead replaces each contiguous run of invalid bytes.
func sameJSONArchiveEntryName(rawName, indexedName string) bool {
	for len(rawName) > 0 && len(indexedName) > 0 {
		rawRune, rawSize := utf8.DecodeRuneInString(rawName)
		indexedRune, indexedSize := utf8.DecodeRuneInString(indexedName)
		if rawRune != indexedRune {
			return false
		}
		rawName, indexedName = rawName[rawSize:], indexedName[indexedSize:]
	}
	return rawName == "" && indexedName == ""
}
