package buildinfo

import (
	"strconv"
	"strings"
)

// Version is overridden by release builds with -ldflags -X.
var Version = "v3.6.0"

// Major-version codename metadata (displayed on 3.x footer & v3.0.0 release).
const (
	Codename      = "长夜"
	CodenameEN    = "Long Night"
	CodenameQuote = "愿人类的夜晚，会是个平静祥和的时代。—— 初濑野阿尔法，《横滨购物纪行》"
)

// CodenameForVersion returns the active major-version codename and quote only for 3.x builds.
func CodenameForVersion(ver string) (string, string) {
	v := strings.TrimSpace(ver)
	v = strings.TrimPrefix(strings.TrimPrefix(v, "v"), "V")
	if strings.HasPrefix(v, "3.") {
		return Codename, CodenameQuote
	}
	return "", ""
}

// IsOfficialReleaseVersion reports whether ver is a clean stable release tag (vMAJOR.MINOR.PATCH)
// without prerelease/dev/preview or build metadata suffixes.
func IsOfficialReleaseVersion(ver string) bool {
	s := strings.TrimSpace(ver)
	if s == "" || strings.ContainsAny(s, "-+") {
		return false
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "dev") || strings.Contains(lower, "preview") || strings.Contains(lower, "local") {
		return false
	}
	s = strings.TrimPrefix(strings.TrimPrefix(s, "v"), "V")
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
		for i := 0; i < len(p); i++ {
			if p[i] < '0' || p[i] > '9' {
				return false
			}
		}
		if len(p) > 1 && p[0] == '0' {
			return false
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return false
		}
	}
	return true
}
