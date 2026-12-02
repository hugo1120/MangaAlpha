package updater

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/xJogger/fake-komga-115/internal/buildinfo"
)

const (
	LayoutStandalone     = "standalone"
	LayoutSymlinkCurrent = "symlink_current"
	LayoutDocker         = "docker"
	LayoutAndroid        = "android"
	LayoutGoRun          = "go_run"
	LayoutUnsupported    = "unsupported"
)

// EnvProbe describes the runtime binary layout inputs for self-update capability probing.
// Production callers leave optional fields zero-valued to inspect the live OS process.
type EnvProbe struct {
	GOOS                    string
	GOARCH                  string
	CurrentVersion          string
	InDocker                bool
	ExecutablePath          string
	Args0                   string
	WorkingDir              string
	TempDir                 string
	GoCacheDirs             []string
	LookPathFn              func(string) (string, error)
	ReadlinkFn              func(string) (string, error)
	LstatFn                 func(string) (os.FileInfo, error)
	StatFn                  func(string) (os.FileInfo, error)
	EvalSymlinksFn          func(string) (string, error)
	CheckWritableFn         func(string) error
	SkipVersionCheckForTest bool
}

// SelfUpdateCapability captures the probed deployment layout and whether in-place self-update is safe.
type SelfUpdateCapability struct {
	Supported       bool
	Reason          string
	Layout          string
	TargetBinPath   string // Mode 1 (standalone): binary file path to replace
	BaseDir         string // Mode 2 (symlink_current): parent directory containing current and releases/
	ReleasesDir     string // Mode 2: <BaseDir>/releases
	CurrentLinkPath string // Mode 2: <BaseDir>/current
	BinaryName      string // Binary filename (e.g. mangaalpha, mangaalpha.exe, fake-komga-115)
	SymlinkIsAbs    bool   // Mode 2: preserve relative vs absolute symlink target style
	CurrentRelDir   string // Mode 2: resolved current target directory under releases/
}

func defaultEnvProbe(goos, goarch, currentVersion string, inDocker bool) EnvProbe {
	exe, _ := os.Executable()
	wd, _ := os.Getwd()
	var args0 string
	if len(os.Args) > 0 {
		args0 = os.Args[0]
	}
	var cacheDirs []string
	for _, key := range []string{"GOCACHE", "GOTMPDIR"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			cacheDirs = append(cacheDirs, v)
		}
	}
	return EnvProbe{
		GOOS:            goos,
		GOARCH:          goarch,
		CurrentVersion:  currentVersion,
		InDocker:        inDocker,
		ExecutablePath:  exe,
		Args0:           args0,
		WorkingDir:      wd,
		TempDir:         os.TempDir(),
		GoCacheDirs:     cacheDirs,
		LookPathFn:      exec.LookPath,
		ReadlinkFn:      os.Readlink,
		LstatFn:         os.Lstat,
		StatFn:          os.Stat,
		EvalSymlinksFn:  filepath.EvalSymlinks,
		CheckWritableFn: checkDirWritable,
	}
}

func normalizeEnvProbe(p EnvProbe) EnvProbe {
	if p.LookPathFn == nil {
		p.LookPathFn = exec.LookPath
	}
	if p.ReadlinkFn == nil {
		p.ReadlinkFn = os.Readlink
	}
	if p.LstatFn == nil {
		p.LstatFn = os.Lstat
	}
	if p.StatFn == nil {
		p.StatFn = os.Stat
	}
	if p.EvalSymlinksFn == nil {
		p.EvalSymlinksFn = filepath.EvalSymlinks
	}
	if p.CheckWritableFn == nil {
		p.CheckWritableFn = checkDirWritable
	}
	return p
}

// DetectSelfUpdateCapability inspects the process execution path and filesystem layout
// to determine whether one-click self-update can safely run.
func DetectSelfUpdateCapability(probe EnvProbe) SelfUpdateCapability {
	p := normalizeEnvProbe(probe)

	if p.InDocker {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutDocker,
			Reason:    "当前运行在 Docker 容器中，请使用 docker pull 拉取新镜像升级",
		}
	}
	if p.GOOS == "android" {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutAndroid,
			Reason:    "Android 客户端请前往「手机端设置」使用应用内 APK 安装更新",
		}
	}
	if p.GOOS != "linux" && p.GOOS != "darwin" && p.GOOS != "windows" {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    fmt.Sprintf("当前平台（%s/%s）暂不支持自动原地升级，请前往 GitHub Release 手动下载", p.GOOS, p.GOARCH),
		}
	}

	exeRaw := strings.TrimSpace(p.ExecutablePath)
	if exeRaw == "" {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    "无法定位当前可执行文件路径，暂不支持自动升级",
		}
	}
	exeClean := filepath.Clean(exeRaw)
	exeResolved := exeClean
	if resolved, err := p.EvalSymlinksFn(exeClean); err == nil && strings.TrimSpace(resolved) != "" {
		exeResolved = filepath.Clean(resolved)
	}

	if isGoRunOrTempBinary(exeClean, exeResolved, p) {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutGoRun,
			Reason:    "当前通过 go run 或临时构建目录运行，请安装到正式目录后再使用一键自升级",
		}
	}

	var capRes SelfUpdateCapability
	if p.GOOS == "windows" {
		capRes = detectWindowsLayout(exeClean, exeResolved, p)
	} else {
		capRes = detectUnixLayout(exeClean, exeResolved, p)
	}
	if capRes.Layout != LayoutStandalone && capRes.Layout != LayoutSymlinkCurrent {
		return capRes
	}

	// Verify target directories are actually writable before checking release version
	// so diagnostic status always reports accurate layout and writable state.
	var writeCheckDirs []string
	switch capRes.Layout {
	case LayoutStandalone:
		writeCheckDirs = []string{filepath.Dir(capRes.TargetBinPath)}
	case LayoutSymlinkCurrent:
		writeCheckDirs = []string{capRes.BaseDir, capRes.ReleasesDir}
	}
	for _, dir := range writeCheckDirs {
		if err := p.CheckWritableFn(dir); err != nil {
			capRes.Supported = false
			capRes.Reason = "目标安装目录或软链接目录无写权限（或处于只读文件系统），请调整目录权限或手动替换升级"
			return capRes
		}
	}

	sourceCheckDir := filepath.Dir(exeResolved)
	if capRes.Layout == LayoutStandalone && capRes.TargetBinPath != "" {
		sourceCheckDir = filepath.Dir(capRes.TargetBinPath)
	}
	if isSourceTreeDir(sourceCheckDir, p.StatFn) {
		capRes.Supported = false
		capRes.Reason = "检测到可执行文件位于源码开发目录中，已禁用自升级以防误覆盖调试二进制"
		return capRes
	}

	if !p.SkipVersionCheckForTest && !buildinfo.IsOfficialReleaseVersion(p.CurrentVersion) {
		capRes.Supported = false
		capRes.Reason = "当前为开发或预览构建，正式发布版本支持一键自升级"
		return capRes
	}

	capRes.Supported = true
	capRes.Reason = ""
	return capRes
}

func detectWindowsLayout(exeClean, exeResolved string, p EnvProbe) SelfUpdateCapability {
	info, err := p.LstatFn(exeClean)
	if err != nil {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    "无法读取当前程序文件属性，暂不支持自动升级",
		}
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    "检测到非常规文件或符号链接部署方式，请手动下载替换",
		}
	}
	if dirInfo, dErr := p.LstatFn(filepath.Dir(exeClean)); dErr == nil && dirInfo.Mode()&os.ModeSymlink != 0 {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    "检测到符号链接目录部署，Windows 暂不支持自动升级，请手动下载替换",
		}
	}
	target := exeClean
	if exeResolved != "" {
		if rInfo, rErr := p.LstatFn(exeResolved); rErr == nil && rInfo.Mode().IsRegular() {
			target = exeResolved
		}
	}
	return SelfUpdateCapability{
		Layout:        LayoutStandalone,
		TargetBinPath: target,
		BinaryName:    filepath.Base(target),
	}
}

func detectUnixLayout(exeClean, exeResolved string, p EnvProbe) SelfUpdateCapability {
	invokedPath := resolveInvokedPath(p.Args0, p.WorkingDir, p.LookPathFn)
	if invokedPath != "" {
		invokedDir := filepath.Dir(invokedPath)
		dirInfo, dirErr := p.LstatFn(invokedDir)
		if dirErr == nil && dirInfo.Mode()&os.ModeSymlink != 0 {
			if capRes, ok := matchSymlinkCurrentLayout(invokedPath, invokedDir, exeResolved, p); ok {
				return capRes
			}
			return SelfUpdateCapability{
				Supported: false,
				Layout:    LayoutUnsupported,
				Reason:    "检测到不支持的软链接目录布局（仅原生支持 current -> releases/<version>/<bin>），请手动更新",
			}
		}
		if invInfo, invErr := p.LstatFn(invokedPath); invErr == nil && invInfo.Mode()&os.ModeSymlink != 0 {
			return SelfUpdateCapability{
				Supported: false,
				Layout:    LayoutUnsupported,
				Reason:    "检测到可执行文件为符号链接（如 /usr/local/bin 软链），暂不支持自动替换，请手动更新",
			}
		}
	}

	// A physical working directory loses the current/ component of a relative
	// argv[0]. Use the resolved executable to recognize the same release layout.
	if capRes, ok := matchCurrentRelease(exeResolved, p); ok {
		return capRes
	}

	exeInfo, exeErr := p.LstatFn(exeClean)
	if exeErr != nil || !exeInfo.Mode().IsRegular() || exeInfo.Mode()&os.ModeSymlink != 0 {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    "无法确认独立可执行文件位置，暂不支持自动更新",
		}
	}
	resInfo, resErr := p.LstatFn(exeResolved)
	if resErr != nil || !resInfo.Mode().IsRegular() {
		return SelfUpdateCapability{
			Supported: false,
			Layout:    LayoutUnsupported,
			Reason:    "无法确认可执行文件真实路径，暂不支持自动更新",
		}
	}
	return SelfUpdateCapability{
		Layout:        LayoutStandalone,
		TargetBinPath: exeResolved,
		BinaryName:    filepath.Base(exeResolved),
	}
}

func matchCurrentRelease(executable string, p EnvProbe) (SelfUpdateCapability, bool) {
	releasesDir := filepath.Dir(filepath.Dir(executable))
	if filepath.Base(releasesDir) != "releases" {
		return SelfUpdateCapability{}, false
	}
	current := filepath.Join(filepath.Dir(releasesDir), "current")
	return matchSymlinkCurrentLayout(filepath.Join(current, filepath.Base(executable)), current, executable, p)
}

// CurrentReleaseDirs reports the link and binary staging parents for the running
// release, independent of argv[0] and write access.
func CurrentReleaseDirs(executable string) (base, releases string) {
	p := normalizeEnvProbe(EnvProbe{})
	resolved, err := p.EvalSymlinksFn(executable)
	if err != nil {
		return "", ""
	}
	capRes, _ := matchCurrentRelease(resolved, p)
	return capRes.BaseDir, capRes.ReleasesDir
}

func matchSymlinkCurrentLayout(invokedPath, invokedDir, exeResolved string, p EnvProbe) (SelfUpdateCapability, bool) {
	if filepath.Base(invokedDir) != "current" {
		return SelfUpdateCapability{}, false
	}
	binName := filepath.Base(invokedPath)
	exeDir := filepath.Dir(exeResolved)
	exeBin := filepath.Base(exeResolved)
	if binName == "" || binName != exeBin {
		return SelfUpdateCapability{}, false
	}
	// The binary inside current/ must be a regular file, not an inner symlink.
	binInfo, err := p.LstatFn(invokedPath)
	if err != nil || !binInfo.Mode().IsRegular() || binInfo.Mode()&os.ModeSymlink != 0 {
		return SelfUpdateCapability{}, false
	}

	evalInvokedDir, err := p.EvalSymlinksFn(invokedDir)
	if err != nil || filepath.Clean(evalInvokedDir) != exeDir {
		return SelfUpdateCapability{}, false
	}
	releasesFromExe := filepath.Dir(exeDir)
	if filepath.Base(releasesFromExe) != "releases" {
		return SelfUpdateCapability{}, false
	}

	baseDir := filepath.Dir(invokedDir)
	expectedReleasesDir := filepath.Join(baseDir, "releases")
	relInfo, err := p.LstatFn(expectedReleasesDir)
	if err != nil || !relInfo.IsDir() || relInfo.Mode()&os.ModeSymlink != 0 {
		return SelfUpdateCapability{}, false
	}
	evalExpectedReleases, err := p.EvalSymlinksFn(expectedReleasesDir)
	if err != nil || filepath.Clean(evalExpectedReleases) != releasesFromExe {
		return SelfUpdateCapability{}, false
	}

	linkTarget, err := p.ReadlinkFn(invokedDir)
	if err != nil || strings.TrimSpace(linkTarget) == "" {
		return SelfUpdateCapability{}, false
	}

	return SelfUpdateCapability{
		Layout:          LayoutSymlinkCurrent,
		BaseDir:         baseDir,
		ReleasesDir:     expectedReleasesDir,
		CurrentLinkPath: invokedDir,
		BinaryName:      exeBin,
		SymlinkIsAbs:    filepath.IsAbs(linkTarget),
		CurrentRelDir:   exeDir,
	}, true
}

func resolveInvokedPath(args0, workingDir string, lookPathFn func(string) (string, error)) string {
	args0 = strings.TrimSpace(args0)
	if args0 == "" {
		return ""
	}
	hasSep := strings.ContainsRune(args0, filepath.Separator) || strings.ContainsRune(args0, '/')
	if hasSep {
		if filepath.IsAbs(args0) {
			return filepath.Clean(args0)
		}
		if strings.TrimSpace(workingDir) == "" {
			return ""
		}
		return filepath.Clean(filepath.Join(workingDir, args0))
	}
	if lookPathFn == nil {
		return ""
	}
	found, err := lookPathFn(args0)
	if err != nil || strings.TrimSpace(found) == "" {
		return ""
	}
	found = strings.TrimSpace(found)
	if filepath.IsAbs(found) {
		return filepath.Clean(found)
	}
	if strings.TrimSpace(workingDir) == "" {
		return ""
	}
	return filepath.Clean(filepath.Join(workingDir, found))
}

func isGoRunOrTempBinary(exeClean, exeResolved string, p EnvProbe) bool {
	return isTemporaryExecutable(exeClean, p.TempDir, p.GoCacheDirs, p.EvalSymlinksFn) ||
		(exeResolved != exeClean && isTemporaryExecutable(exeResolved, p.TempDir, p.GoCacheDirs, p.EvalSymlinksFn))
}

// IsTemporaryExecutable identifies binaries launched from a system temp or Go build directory.
func IsTemporaryExecutable(executable, tempDir string, goCacheDirs []string) bool {
	evalSymlinks := filepath.EvalSymlinks
	if isTemporaryExecutable(executable, tempDir, goCacheDirs, evalSymlinks) {
		return true
	}
	resolved, err := evalSymlinks(executable)
	return err == nil && resolved != executable && isTemporaryExecutable(resolved, tempDir, goCacheDirs, evalSymlinks)
}

func isTemporaryExecutable(executable, tempDir string, goCacheDirs []string, evalSymlinks func(string) (string, error)) bool {
	slash := strings.ToLower(filepath.ToSlash(executable))
	if strings.Contains(slash, "/go-build") || strings.Contains(slash, "___go_build") {
		return true
	}
	for _, dir := range goCacheDirs {
		if isWithinDir(dir, executable, evalSymlinks) {
			return true
		}
	}
	return isWithinDir(tempDir, executable, evalSymlinks)
}

func isWithinDir(baseDir, targetPath string, evalFn func(string) (string, error)) bool {
	baseDir = strings.TrimSpace(baseDir)
	targetPath = strings.TrimSpace(targetPath)
	if baseDir == "" || targetPath == "" {
		return false
	}
	baseClean := filepath.Clean(baseDir)
	targetClean := filepath.Clean(targetPath)
	if hasPathPrefix(baseClean, targetClean) {
		return true
	}
	if evalFn != nil {
		if eb, err1 := evalFn(baseClean); err1 == nil {
			if et, err2 := evalFn(targetClean); err2 == nil {
				return hasPathPrefix(filepath.Clean(eb), filepath.Clean(et))
			}
		}
	}
	return false
}

func hasPathPrefix(baseClean, targetClean string) bool {
	rel, err := filepath.Rel(baseClean, targetClean)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func checkDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".mangaalpha-write-probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

func isSourceTreeDir(dir string, statFn func(string) (os.FileInfo, error)) bool {
	if dir == "" || statFn == nil {
		return false
	}
	if _, err := statFn(filepath.Join(dir, "go.mod")); err != nil {
		return false
	}
	if _, err := statFn(filepath.Join(dir, "cmd", "server", "main.go")); err != nil {
		return false
	}
	return true
}
