package updater

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/updater/updatertest"
)

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"v2.5.0", "v2.4.0", 1},
		{"2.5.0", "v2.5.0-preview.8", 1},
		{"v2.5.0", "v2.5.0-dev", 1},
		{"v2.5.0", "v2.5.0+abc123", 0},
		{"v2.4.0", "v2.5.0", -1},
		{"v2.4.0", "v2.5.0-preview+7899704", -1},
		{"v2.5.0", "v2.5.0", 0},
	}
	for _, tc := range cases {
		got := CompareVersions(tc.a, tc.b)
		if (got > 0 && tc.want <= 0) || (got < 0 && tc.want >= 0) || (got == 0 && tc.want != 0) {
			t.Fatalf("CompareVersions(%q, %q) = %d, want sign %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestCheckNowAndVerifiedAssetDownload(t *testing.T) {
	ctx := context.Background()
	store, err := database.Open(filepath.Join(t.TempDir(), "updater.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	apkPayload := []byte("fake-signed-apk-binary-payload-v2.5.0")
	sum := sha256.Sum256(apkPayload)
	sumHex := hex.EncodeToString(sum[:])

	var serverURL string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v2.5.0",
				"html_url":     "https://github.com/xJogger/MangaAlpha/releases/tag/v2.5.0",
				"body":         "## MangaAlpha 2.5.0\n- New features",
				"published_at": "2026-11-22T00:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 "mangaalpha-arm64.apk",
						"browser_download_url": serverURL + "/dl/mangaalpha-arm64.apk",
						"size":                 len(apkPayload),
					},
					{
						"name":                 "SHA256SUMS",
						"browser_download_url": serverURL + "/dl/SHA256SUMS",
						"size":                 90,
					},
				},
			})
		case "/dl/SHA256SUMS":
			fmt.Fprintf(w, "%s  mangaalpha-arm64.apk\n", sumHex)
		case "/dl/mangaalpha-arm64.apk":
			_, _ = w.Write(apkPayload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()
	serverURL = ts.URL

	svc := NewService(store, nil)
	defer svc.Close()
	svc.releaseAPIURL = ts.URL + "/releases/latest"
	svc.currentVersion = "v2.4.0"
	svc.goos = "android"
	svc.goarch = "arm64"
	svc.inDocker = false
	svc.allowLoopbackTest = true

	st, err := svc.CheckNow(ctx)
	if err != nil {
		t.Fatalf("CheckNow: %v", err)
	}
	if !st.HasUpdate || st.LatestVersion != "v2.5.0" || st.AssetName != "mangaalpha-arm64.apk" {
		t.Fatalf("unexpected status: %+v", st)
	}
	if st.SelfUpdateSupported || st.SelfUpdateLayout != LayoutAndroid {
		t.Fatalf("expected android selfUpdateSupported=false layout=android, got %+v", st)
	}

	var maxSeen int64
	apkPath, err := svc.DownloadVerifiedAsset(ctx, t.TempDir(), func(done, total int64) {
		if done > maxSeen {
			maxSeen = done
		}
	})
	if err != nil {
		t.Fatalf("DownloadVerifiedAsset: %v", err)
	}
	gotBytes, err := os.ReadFile(apkPath)
	if err != nil || string(gotBytes) != string(apkPayload) {
		t.Fatalf("downloaded file mismatch: err=%v len=%d", err, len(gotBytes))
	}
	if maxSeen != int64(len(apkPayload)) {
		t.Fatalf("progress callback maxSeen=%d want %d", maxSeen, len(apkPayload))
	}

	// Dismiss version hides update banner flag
	dismiss := "v2.5.0"
	st2, err := svc.UpdateConfig(ctx, nil, &dismiss)
	if err != nil || !st2.Dismissed {
		t.Fatalf("expected dismissed=true, got %+v err=%v", st2, err)
	}
}

func TestAllowedUpdateURLAndRedirectRejection(t *testing.T) {
	allowed := []string{
		"https://github.com/xJogger/MangaAlpha/releases/download/v3.5.0/mangaalpha_v3.5.0_linux_amd64.tar.gz",
		"https://objects.githubusercontent.com/github-production-release-asset-2e65be/abc",
		"https://release-assets.githubusercontent.com/github-production-release-asset/def",
		"https://api.github.com/repos/xJogger/MangaAlpha/releases/latest",
	}
	for _, u := range allowed {
		if err := isAllowedUpdateURL(u, false); err != nil {
			t.Fatalf("expected allowed URL %q, got err: %v", u, err)
		}
	}
	rejected := []string{
		"http://github.com/xJogger/MangaAlpha/releases/latest",
		"https://evil.example.com/mangaalpha.tar.gz",
		"https://user:pass@github.com/xJogger/MangaAlpha",
		"http://127.0.0.1:25600/evil",
		"file:///etc/passwd",
	}
	for _, u := range rejected {
		if err := isAllowedUpdateURL(u, false); err == nil {
			t.Fatalf("expected URL %q to be rejected", u)
		}
	}
}

func TestDetectSelfUpdateCapabilityLayouts(t *testing.T) {
	t.Run("docker", func(t *testing.T) {
		c := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0", InDocker: true,
		})
		if c.Supported || c.Layout != LayoutDocker || !strings.Contains(c.Reason, "docker pull") {
			t.Fatalf("unexpected docker capability: %+v", c)
		}
	})

	t.Run("android", func(t *testing.T) {
		c := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "android", GOARCH: "arm64", CurrentVersion: "v3.4.0",
		})
		if c.Supported || c.Layout != LayoutAndroid || !strings.Contains(c.Reason, "APK") {
			t.Fatalf("unexpected android capability: %+v", c)
		}
	})

	t.Run("go_run_and_temp_dir", func(t *testing.T) {
		tmpRoot := t.TempDir()
		c1 := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: filepath.Join(tmpRoot, "go-build1234", "b001", "exe", "server"),
			TempDir:        "/nonexistent-tmp",
		})
		if c1.Supported || c1.Layout != LayoutGoRun {
			t.Fatalf("expected go_run for go-build path, got %+v", c1)
		}
		binInTmp := filepath.Join(tmpRoot, "mangaalpha")
		_ = os.WriteFile(binInTmp, []byte("bin"), 0o755)
		c2 := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: binInTmp,
			Args0:          binInTmp,
			TempDir:        tmpRoot,
		})
		if c2.Supported || c2.Layout != LayoutGoRun {
			t.Fatalf("expected go_run for temp dir binary, got %+v", c2)
		}
	})

	t.Run("standalone_valid_readonly_and_preview", func(t *testing.T) {
		appDir := filepath.Join(t.TempDir(), "opt-mangaalpha")
		if err := os.MkdirAll(appDir, 0o755); err != nil {
			t.Fatal(err)
		}
		bin := filepath.Join(appDir, "mangaalpha")
		if err := os.WriteFile(bin, []byte("binary"), 0o755); err != nil {
			t.Fatal(err)
		}

		// Valid official release
		cOK := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: bin, Args0: bin, TempDir: "/nonexistent-tmp",
		})
		resolvedBin, err := filepath.EvalSymlinks(bin)
		if err != nil {
			t.Fatal(err)
		}
		if !cOK.Supported || cOK.Layout != LayoutStandalone || cOK.TargetBinPath != resolvedBin {
			t.Fatalf("expected valid standalone capability, got %+v", cOK)
		}

		// Preview build keeps detected layout and returns exact reason
		cPrev := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.5.0-local-preview.1",
			ExecutablePath: bin, Args0: bin, TempDir: "/nonexistent-tmp",
		})
		if cPrev.Supported || cPrev.Layout != LayoutStandalone || !strings.Contains(cPrev.Reason, "开发或预览构建") {
			t.Fatalf("expected preview rejection keeping layout=standalone, got %+v", cPrev)
		}

		// Read-only directory keeps detected layout and disables self-update
		cRO := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: bin, Args0: bin, TempDir: "/nonexistent-tmp",
			CheckWritableFn: func(string) error { return fs.ErrPermission },
		})
		if cRO.Supported || cRO.Layout != LayoutStandalone || !strings.Contains(cRO.Reason, "写权限") {
			t.Fatalf("expected readonly rejection keeping layout=standalone, got %+v", cRO)
		}
	})

	t.Run("symlink_current_and_unknown_symlinks", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Unix deployment symlinks")
		}
		root, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		relDir := filepath.Join(root, "releases", "v3.4.0")
		if err := os.MkdirAll(relDir, 0o755); err != nil {
			t.Fatal(err)
		}
		realBin := filepath.Join(relDir, "fake-komga-115")
		if err := os.WriteFile(realBin, []byte("v3.4.0"), 0o755); err != nil {
			t.Fatal(err)
		}
		currentLink := filepath.Join(root, "current")
		if err := os.Symlink(filepath.Join("releases", "v3.4.0"), currentLink); err != nil {
			t.Fatal(err)
		}
		invoked := filepath.Join(currentLink, "fake-komga-115")

		// Linux /proc/self/exe returns resolved path while Args[0] keeps current/ symlink
		cSym := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: realBin, Args0: invoked, TempDir: "/nonexistent-tmp",
		})
		if !cSym.Supported || cSym.Layout != LayoutSymlinkCurrent || cSym.BinaryName != "fake-komga-115" || cSym.SymlinkIsAbs {
			t.Fatalf("expected valid symlink_current layout, got %+v", cSym)
		}

		// Relative invocation ./current/fake-komga-115 with WorkingDir
		cRel := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: realBin, Args0: "./current/fake-komga-115", WorkingDir: root, TempDir: "/nonexistent-tmp",
		})
		if !cRel.Supported || cRel.Layout != LayoutSymlinkCurrent {
			t.Fatalf("expected relative Args0 symlink_current layout, got %+v", cRel)
		}

		// Unknown symlink: latest -> releases/v3.4.0
		latestLink := filepath.Join(root, "latest")
		if err := os.Symlink(filepath.Join("releases", "v3.4.0"), latestLink); err != nil {
			t.Fatal(err)
		}
		cBadName := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: realBin, Args0: filepath.Join(latestLink, "fake-komga-115"), TempDir: "/nonexistent-tmp",
		})
		if cBadName.Supported || cBadName.Layout != LayoutUnsupported {
			t.Fatalf("expected unsupported for non-current symlink, got %+v", cBadName)
		}

		// Unknown symlink: binary file itself is symlink
		usrBinDir := filepath.Join(root, "usrbin")
		_ = os.MkdirAll(usrBinDir, 0o755)
		fileSym := filepath.Join(usrBinDir, "mangaalpha")
		if err := os.Symlink(realBin, fileSym); err != nil {
			t.Fatal(err)
		}
		cFileSym := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: realBin, Args0: fileSym, TempDir: "/nonexistent-tmp",
		})
		if cFileSym.Supported || cFileSym.Layout != LayoutUnsupported {
			t.Fatalf("expected unsupported for direct binary symlink, got %+v", cFileSym)
		}

		// Unknown symlink: cross-directory current -> /other/v3.4.0
		otherDir := filepath.Join(t.TempDir(), "other", "v3.4.0")
		_ = os.MkdirAll(otherDir, 0o755)
		otherBin := filepath.Join(otherDir, "mangaalpha")
		_ = os.WriteFile(otherBin, []byte("bin"), 0o755)
		crossBase := filepath.Join(t.TempDir(), "cross")
		_ = os.MkdirAll(filepath.Join(crossBase, "releases"), 0o755)
		_ = os.Symlink(otherDir, filepath.Join(crossBase, "current"))
		cCross := DetectSelfUpdateCapability(EnvProbe{
			GOOS: "linux", GOARCH: "amd64", CurrentVersion: "v3.4.0",
			ExecutablePath: otherBin, Args0: filepath.Join(crossBase, "current", "mangaalpha"), TempDir: "/nonexistent-tmp",
		})
		if cCross.Supported || cCross.Layout != LayoutUnsupported {
			t.Fatalf("expected unsupported for cross-dir symlink, got %+v", cCross)
		}
	})
}

func makeTarGz(t *testing.T, entries []struct {
	name     string
	typeflag byte
	body     []byte
	linkname string
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for _, e := range entries {
		hdr := &tar.Header{
			Name:     e.name,
			Typeflag: e.typeflag,
			Size:     int64(len(e.body)),
			Mode:     0o755,
			Linkname: e.linkname,
		}
		if e.typeflag == tar.TypeDir {
			hdr.Mode = 0o755
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if len(e.body) > 0 {
			if _, err := tw.Write(e.body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeZip(t *testing.T, entries []struct {
	name string
	body []byte
	mode fs.FileMode
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		hdr := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		if e.mode != 0 {
			hdr.SetMode(e.mode)
		} else {
			hdr.SetMode(0o755)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if len(e.body) > 0 {
			if _, err := w.Write(e.body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestExtractVerifiedBinaryAndVersionCheck(t *testing.T) {
	ctx := context.Background()
	pkg := "mangaalpha_v3.5.0_linux_amd64"
	nativeBinary := updatertest.Executable(t, "v3.5.0")

	// Valid tar.gz
	tarPath := filepath.Join(t.TempDir(), "good.tar.gz")
	_ = os.WriteFile(tarPath, makeTarGz(t, []struct {
		name     string
		typeflag byte
		body     []byte
		linkname string
	}{
		{name: pkg + "/", typeflag: tar.TypeDir},
		{name: pkg + "/README.md", typeflag: tar.TypeReg, body: []byte("readme")},
		{name: pkg + "/mangaalpha", typeflag: tar.TypeReg, body: nativeBinary},
	}), 0o600)

	staged := filepath.Join(t.TempDir(), expectedReleaseBinaryName(runtime.GOOS))
	if err := ExtractVerifiedBinary(ctx, tarPath, "v3.5.0", "linux", "amd64", staged); err != nil {
		t.Fatalf("ExtractVerifiedBinary tar.gz: %v", err)
	}
	if err := verifyStagedBinaryVersion(ctx, staged, "v3.5.0"); err != nil {
		t.Fatalf("verifyStagedBinaryVersion expected pass: %v", err)
	}
	if err := verifyStagedBinaryVersion(ctx, staged, "v3.6.0"); err == nil {
		t.Fatalf("expected version mismatch to fail")
	}

	// Reject tar.gz with zip-slip
	slipPath := filepath.Join(t.TempDir(), "slip.tar.gz")
	_ = os.WriteFile(slipPath, makeTarGz(t, []struct {
		name     string
		typeflag byte
		body     []byte
		linkname string
	}{
		{name: pkg + "/../../evil", typeflag: tar.TypeReg, body: []byte("x")},
		{name: pkg + "/mangaalpha", typeflag: tar.TypeReg, body: []byte("unused executable")},
	}), 0o600)
	if err := ExtractVerifiedBinary(ctx, slipPath, "v3.5.0", "linux", "amd64", filepath.Join(t.TempDir(), "b")); err == nil {
		t.Fatalf("expected zip-slip tar.gz to be rejected")
	}

	// Reject tar.gz with symlink
	symPath := filepath.Join(t.TempDir(), "sym.tar.gz")
	_ = os.WriteFile(symPath, makeTarGz(t, []struct {
		name     string
		typeflag byte
		body     []byte
		linkname string
	}{
		{name: pkg + "/link", typeflag: tar.TypeSymlink, linkname: "/etc/passwd"},
		{name: pkg + "/mangaalpha", typeflag: tar.TypeReg, body: []byte("unused executable")},
	}), 0o600)
	if err := ExtractVerifiedBinary(ctx, symPath, "v3.5.0", "linux", "amd64", filepath.Join(t.TempDir(), "b")); err == nil {
		t.Fatalf("expected symlink tar.gz to be rejected")
	}

	// Reject tar.gz with extra binary outside expected path
	extraPath := filepath.Join(t.TempDir(), "extra.tar.gz")
	_ = os.WriteFile(extraPath, makeTarGz(t, []struct {
		name     string
		typeflag byte
		body     []byte
		linkname string
	}{
		{name: pkg + "/docs/mangaalpha", typeflag: tar.TypeReg, body: []byte("unused executable")},
		{name: pkg + "/mangaalpha", typeflag: tar.TypeReg, body: []byte("unused executable")},
	}), 0o600)
	if err := ExtractVerifiedBinary(ctx, extraPath, "v3.5.0", "linux", "amd64", filepath.Join(t.TempDir(), "b")); err == nil {
		t.Fatalf("expected extra executable tar.gz to be rejected")
	}

	// Valid zip (windows)
	winPkg := "mangaalpha_v3.5.0_windows_amd64"
	winExe := []byte("MZ-fake-windows-exe")
	zipPath := filepath.Join(t.TempDir(), "good.zip")
	_ = os.WriteFile(zipPath, makeZip(t, []struct {
		name string
		body []byte
		mode fs.FileMode
	}{
		{name: winPkg + "/README.md", body: []byte("hi")},
		{name: winPkg + "/mangaalpha.exe", body: winExe},
	}), 0o600)
	winStaged := filepath.Join(t.TempDir(), "mangaalpha.exe")
	if err := ExtractVerifiedBinary(ctx, zipPath, "v3.5.0", "windows", "amd64", winStaged); err != nil {
		t.Fatalf("ExtractVerifiedBinary zip: %v", err)
	}
	if got, _ := os.ReadFile(winStaged); string(got) != string(winExe) {
		t.Fatalf("extracted zip exe mismatch")
	}

	// Reject zip with path traversal
	badZip := filepath.Join(t.TempDir(), "bad.zip")
	_ = os.WriteFile(badZip, makeZip(t, []struct {
		name string
		body []byte
		mode fs.FileMode
	}{
		{name: winPkg + "/../mangaalpha.exe", body: winExe},
	}), 0o600)
	if err := ExtractVerifiedBinary(ctx, badZip, "v3.5.0", "windows", "amd64", filepath.Join(t.TempDir(), "x.exe")); err == nil {
		t.Fatalf("expected path traversal zip to fail")
	}

	// Reject zip with symlink entry
	symZip := filepath.Join(t.TempDir(), "sym.zip")
	_ = os.WriteFile(symZip, makeZip(t, []struct {
		name string
		body []byte
		mode fs.FileMode
	}{
		{name: winPkg + "/badlink", body: []byte("/etc/passwd"), mode: fs.ModeSymlink | 0o777},
		{name: winPkg + "/mangaalpha.exe", body: winExe},
	}), 0o600)
	if err := ExtractVerifiedBinary(ctx, symZip, "v3.5.0", "windows", "amd64", filepath.Join(t.TempDir(), "x.exe")); err == nil {
		t.Fatalf("expected symlink zip to fail")
	}
}

func TestSelfUpdateApplyFlowBackupAndFailureHandling(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("native server self-update is unavailable")
	}
	t.Run(LayoutStandalone, func(t *testing.T) {
		testSelfUpdateApplyFlow(t, LayoutStandalone)
	})
	if runtime.GOOS != "windows" {
		t.Run(LayoutSymlinkCurrent, func(t *testing.T) {
			testSelfUpdateApplyFlow(t, LayoutSymlinkCurrent)
		})
	}
}

func testSelfUpdateApplyFlow(t *testing.T, layout string) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := database.Open(filepath.Join(dataDir, "fake-komga-115.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	installDir := filepath.Join(t.TempDir(), "install")
	stagingParent := installDir
	exeDir := installDir
	if layout == LayoutSymlinkCurrent {
		stagingParent = filepath.Join(installDir, "releases")
		exeDir = filepath.Join(stagingParent, "v3.4.0")
	}
	if err := os.MkdirAll(exeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	curBin := filepath.Join(exeDir, expectedReleaseBinaryName(runtime.GOOS))
	if err := os.WriteFile(curBin, []byte("old-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	if layout == LayoutSymlinkCurrent {
		if err := os.Symlink(filepath.Join("releases", "v3.4.0"), filepath.Join(installDir, "current")); err != nil {
			t.Fatal(err)
		}
	}

	pkg := expectedReleasePackagePrefix("v3.5.0", runtime.GOOS, runtime.GOARCH)
	assetName := expectedAssetFilename("v3.5.0", runtime.GOOS, runtime.GOARCH)
	payload := updatertest.Executable(t, "v3.5.0")
	var archiveBytes []byte
	if runtime.GOOS == "windows" {
		archiveBytes = makeZip(t, []struct {
			name string
			body []byte
			mode fs.FileMode
		}{{name: pkg + "/mangaalpha.exe", body: payload}})
	} else {
		archiveBytes = makeTarGz(t, []struct {
			name     string
			typeflag byte
			body     []byte
			linkname string
		}{{name: pkg + "/mangaalpha", typeflag: tar.TypeReg, body: payload}})
	}
	goodSum := sha256.Sum256(archiveBytes)
	goodHex := hex.EncodeToString(goodSum[:])

	serveTampered := false
	var serverURL string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v3.5.0",
				"html_url":     "https://github.com/xJogger/MangaAlpha/releases/tag/v3.5.0",
				"body":         "release notes",
				"published_at": "2026-11-27T00:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 assetName,
						"browser_download_url": serverURL + "/dl/pkg.tar.gz",
						"size":                 len(archiveBytes),
					},
					{
						"name":                 "SHA256SUMS",
						"browser_download_url": serverURL + "/dl/SHA256SUMS",
						"size":                 128,
					},
				},
			})
		case "/dl/SHA256SUMS":
			fmt.Fprintf(w, "%s  %s\n", goodHex, assetName)
		case "/dl/pkg.tar.gz":
			if serveTampered {
				_, _ = w.Write([]byte("tampered-payload"))
				return
			}
			_, _ = w.Write(archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()
	serverURL = ts.URL

	svc := NewService(store, nil)
	defer svc.Close()
	svc.SetDataDir(dataDir)
	svc.releaseAPIURL = ts.URL + "/releases/latest"
	svc.currentVersion = "v3.4.0"
	svc.allowLoopbackTest = true
	svc.restartNotifyDelay = 0
	svc.SetEnvProbe(&EnvProbe{
		ExecutablePath: curBin,
		Args0:          curBin,
		TempDir:        "/nonexistent-tmp",
	})

	if _, err := svc.CheckNow(ctx); err != nil {
		t.Fatalf("CheckNow: %v", err)
	}

	if _, err := svc.StartSelfUpdate(ctx, ApplyRequest{}); !errors.Is(err, ErrVersionRequired) {
		t.Fatalf("expected a required version, got %v", err)
	}

	// 1. Insufficient disk space intercepts backupDb=true synchronously
	svc.freeSpaceFn = func(string) (int64, error) { return 1024, nil }
	if _, err := svc.StartSelfUpdate(ctx, ApplyRequest{Version: "v3.5.0", BackupDB: true}); !errors.Is(err, ErrInsufficientDiskSpace) {
		t.Fatalf("expected ErrInsufficientDiskSpace, got %v", err)
	}

	// 2. Tampered archive fails SHA-256, cleans temp staging dirs, sets failed state
	svc.freeSpaceFn = func(string) (int64, error) { return 10 << 30, nil }
	serveTampered = true
	if _, err := svc.StartSelfUpdate(ctx, ApplyRequest{Version: "v3.5.0", BackupDB: false}); err != nil {
		t.Fatalf("StartSelfUpdate tampered start: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := svc.Status(ctx)
		if st.SelfUpdateState == SelfUpdateStateFailed {
			if st.SelfUpdateError == "" {
				t.Fatalf("expected SelfUpdateError on failed update")
			}
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if st := svc.Status(ctx); st.SelfUpdateState != SelfUpdateStateFailed {
		t.Fatalf("expected state=failed, got %+v", st)
	}
	entries, err := os.ReadDir(stagingParent)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), StagingDirPrefix) {
			t.Fatalf("leftover staging dir %s after failure", e.Name())
		}
	}

	// 3. Valid update with backupDb=true succeeds, creates SQLite backup, emits SelfUpdatePlan
	serveTampered = false
	if _, err := svc.StartSelfUpdate(ctx, ApplyRequest{Version: "v3.5.0", BackupDB: true}); err != nil {
		t.Fatalf("StartSelfUpdate valid: %v", err)
	}
	if _, err := svc.StartSelfUpdate(ctx, ApplyRequest{Version: "v3.5.0", BackupDB: false}); !errors.Is(err, ErrSelfUpdateInProgress) {
		t.Fatalf("expected concurrent StartSelfUpdate -> ErrSelfUpdateInProgress, got %v", err)
	}

	var plan SelfUpdatePlan
	select {
	case plan = <-svc.RestartCh():
	case <-time.After(8 * time.Second):
		t.Fatalf("timed out waiting for RestartCh plan (status=%+v)", svc.Status(ctx))
	}
	defer plan.CleanupStaging()
	if plan.TargetVersion != "v3.5.0" || plan.Layout != layout || plan.BackupPath == "" {
		t.Fatalf("unexpected SelfUpdatePlan: %+v", plan)
	}
	stagedInParent, err := filepath.EvalSymlinks(filepath.Dir(plan.StagingDir))
	if err != nil {
		t.Fatal(err)
	}
	wantParent, err := filepath.EvalSymlinks(stagingParent)
	if err != nil {
		t.Fatal(err)
	}
	if stagedInParent != wantParent || filepath.Dir(plan.StagedBinPath) != plan.StagingDir {
		t.Fatalf("staged binary at %q, want a staging directory in %q", plan.StagedBinPath, wantParent)
	}
	if !strings.Contains(plan.BackupPath, "db-before-self-update-v3.4.0-to-v3.5.0-") || filepath.Base(plan.BackupPath) != "fake-komga-115.db" {
		t.Fatalf("unexpected backup path: %q", plan.BackupPath)
	}
	backupStore, err := database.Open(plan.BackupPath)
	if err != nil {
		t.Fatalf("open backup sqlite: %v", err)
	}
	_ = backupStore.Close()
}

func TestUpdateStatusOmitsSensitiveErrorDetails(t *testing.T) {
	service := NewService(nil, nil)
	defer service.Close()
	fixtureURL := &url.URL{
		Scheme: "https", Host: "example.invalid", Path: "/release",
		User: url.UserPassword("fixture-user", "fixture-password"), RawQuery: "token=fixture-token",
	}
	path := filepath.Join(t.TempDir(), "example installation", "update")
	pathErr := &os.PathError{Op: "open", Path: path, Err: os.ErrPermission}
	service.recordError(&url.Error{Op: "Get", URL: fixtureURL.String(), Err: context.DeadlineExceeded})
	service.failSelfUpdate(UpdateError("写入更新包失败", pathErr))
	status := service.Status(context.Background())
	if !strings.Contains(status.LastError, "超时") || !strings.Contains(status.SelfUpdateError, "权限不足") {
		t.Fatalf("expected useful, safe error categories, got %q and %q", status.LastError, status.SelfUpdateError)
	}
	for _, detail := range []string{status.LastError, status.SelfUpdateError, status.SelfUpdateMessage} {
		for _, forbidden := range []string{path, fixtureURL.Host, "fixture-user", "fixture-password", "fixture-token"} {
			if strings.Contains(detail, forbidden) {
				t.Fatal("sensitive error detail was exposed")
			}
		}
	}
}
