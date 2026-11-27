package updater

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"
)

const (
	maxArchiveEntries               = 512
	maxArchiveTotalUncompressedSize = 512 << 20 // 512 MiB
	maxArchiveBinarySize            = 256 << 20 // 256 MiB
	maxVersionOutputBytes           = 4 << 10   // 4 KiB
)

func expectedReleasePackagePrefix(version, goos, goarch string) string {
	return fmt.Sprintf("mangaalpha_%s_%s_%s", ensureVPrefix(version), goos, goarch)
}

func expectedReleaseBinaryName(goos string) string {
	if goos == "windows" {
		return "mangaalpha.exe"
	}
	return "mangaalpha"
}

// ExtractVerifiedBinary securely extracts ONLY the single expected executable
// (<package>/mangaalpha or <package>/mangaalpha.exe) from a verified release archive
// into destPath, rejecting path traversal, symlinks, special files, excessive entries,
// decompression bombs, and unexpected or duplicate executables.
func ExtractVerifiedBinary(
	ctx context.Context,
	archivePath string,
	targetVersion string,
	goos string,
	goarch string,
	destPath string,
) error {
	pkgPrefix := expectedReleasePackagePrefix(targetVersion, goos, goarch)
	binName := expectedReleaseBinaryName(goos)
	wantEntry := pkgPrefix + "/" + binName

	if err := os.MkdirAll(filepath.Dir(destPath), 0o700); err != nil {
		return err
	}

	switch goos {
	case "windows":
		return extractFromZip(ctx, archivePath, pkgPrefix, wantEntry, binName, destPath)
	case "linux", "darwin":
		return extractFromTarGz(ctx, archivePath, pkgPrefix, wantEntry, binName, destPath)
	default:
		return fmt.Errorf("unsupported target platform for extraction: %s/%s", goos, goarch)
	}
}

func validateArchiveEntryPath(rawName string, isDir bool) (string, error) {
	if rawName == "" {
		return "", errors.New("empty archive entry name")
	}
	if strings.ContainsRune(rawName, 0) || strings.ContainsRune(rawName, '\\') {
		return "", fmt.Errorf("unsafe archive entry path: %q", rawName)
	}
	if strings.HasPrefix(rawName, "/") {
		return "", fmt.Errorf("absolute archive entry path rejected: %q", rawName)
	}
	if len(rawName) >= 2 && ((rawName[0] >= 'a' && rawName[0] <= 'z') || (rawName[0] >= 'A' && rawName[0] <= 'Z')) && rawName[1] == ':' {
		return "", fmt.Errorf("drive-qualified archive entry path rejected: %q", rawName)
	}
	trimmed := strings.TrimSuffix(rawName, "/")
	if trimmed == "" || trimmed == "." {
		return ".", nil
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("path traversal segment rejected in archive entry: %q", rawName)
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("path traversal rejected in archive entry: %q", rawName)
	}
	if !isDir && strings.HasSuffix(rawName, "/") {
		return "", fmt.Errorf("file entry unexpectedly ends with slash: %q", rawName)
	}
	return cleaned, nil
}

func extractFromTarGz(ctx context.Context, archivePath, pkgPrefix, wantEntry, binName, destPath string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("open gzip archive: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	var (
		entries      int
		totalBytes   int64
		matchedCount int
	)
	for {
		if ctx != nil && ctx.Err() != nil {
			_ = os.Remove(destPath)
			return ctx.Err()
		}
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			_ = os.Remove(destPath)
			return fmt.Errorf("read tar archive: %w", err)
		}
		entries++
		if entries > maxArchiveEntries {
			_ = os.Remove(destPath)
			return fmt.Errorf("archive exceeds max entry limit (%d)", maxArchiveEntries)
		}
		switch hdr.Typeflag {
		case tar.TypeReg, tar.TypeDir:
		case tar.TypeSymlink, tar.TypeLink:
			_ = os.Remove(destPath)
			return fmt.Errorf("archive contains disallowed link entry: %q", hdr.Name)
		default:
			_ = os.Remove(destPath)
			return fmt.Errorf("archive contains disallowed special entry %q (type %d)", hdr.Name, hdr.Typeflag)
		}

		isDir := hdr.Typeflag == tar.TypeDir
		cleanName, pErr := validateArchiveEntryPath(hdr.Name, isDir)
		if pErr != nil {
			_ = os.Remove(destPath)
			return pErr
		}
		if cleanName != "." && cleanName != pkgPrefix && !strings.HasPrefix(cleanName, pkgPrefix+"/") {
			_ = os.Remove(destPath)
			return fmt.Errorf("archive entry %q escapes expected package directory %q", cleanName, pkgPrefix)
		}

		if hdr.Size < 0 || hdr.Size > maxArchiveBinarySize {
			_ = os.Remove(destPath)
			return fmt.Errorf("archive entry %q exceeds size limit", cleanName)
		}
		totalBytes += hdr.Size
		if totalBytes > maxArchiveTotalUncompressedSize {
			_ = os.Remove(destPath)
			return fmt.Errorf("archive exceeds max uncompressed byte limit (%d)", maxArchiveTotalUncompressedSize)
		}

		if cleanName == wantEntry {
			if isDir {
				_ = os.Remove(destPath)
				return fmt.Errorf("expected binary %q is a directory", wantEntry)
			}
			matchedCount++
			if matchedCount > 1 {
				_ = os.Remove(destPath)
				return fmt.Errorf("duplicate executable entry %q in archive", wantEntry)
			}
			if hdr.Size == 0 {
				_ = os.Remove(destPath)
				return fmt.Errorf("executable entry %q is empty", wantEntry)
			}
			if err := writeExtractedBinary(destPath, tr, hdr.Size, 0o755); err != nil {
				_ = os.Remove(destPath)
				return err
			}
			continue
		}

		if !isDir && path.Base(cleanName) == binName {
			_ = os.Remove(destPath)
			return fmt.Errorf("unexpected extra executable %q found in archive", cleanName)
		}
		if !isDir && hdr.Size > 0 {
			n, cErr := io.Copy(io.Discard, io.LimitReader(tr, maxArchiveBinarySize+1))
			if cErr != nil {
				_ = os.Remove(destPath)
				return cErr
			}
			if n > maxArchiveBinarySize {
				_ = os.Remove(destPath)
				return fmt.Errorf("archive entry %q exceeded declared size", cleanName)
			}
		}
	}

	if matchedCount != 1 {
		_ = os.Remove(destPath)
		return fmt.Errorf("archive did not contain expected executable %q", wantEntry)
	}
	return nil
}

func extractFromZip(ctx context.Context, archivePath, pkgPrefix, wantEntry, binName, destPath string) error {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return fmt.Errorf("open zip archive: %w", err)
	}
	defer zr.Close()

	if len(zr.File) > maxArchiveEntries {
		return fmt.Errorf("zip archive exceeds max entry limit (%d)", maxArchiveEntries)
	}

	var (
		totalBytes   int64
		matchedCount int
	)
	for _, zf := range zr.File {
		if ctx != nil && ctx.Err() != nil {
			_ = os.Remove(destPath)
			return ctx.Err()
		}
		mode := zf.Mode()
		if mode&os.ModeSymlink != 0 || mode&os.ModeNamedPipe != 0 || mode&os.ModeSocket != 0 || mode&os.ModeDevice != 0 {
			_ = os.Remove(destPath)
			return fmt.Errorf("zip archive contains disallowed special entry: %q", zf.Name)
		}
		isDir := zf.FileInfo().IsDir()
		cleanName, pErr := validateArchiveEntryPath(zf.Name, isDir)
		if pErr != nil {
			_ = os.Remove(destPath)
			return pErr
		}
		if cleanName != "." && cleanName != pkgPrefix && !strings.HasPrefix(cleanName, pkgPrefix+"/") {
			_ = os.Remove(destPath)
			return fmt.Errorf("zip entry %q escapes expected package directory %q", cleanName, pkgPrefix)
		}
		if !isDir && zf.Method != zip.Store && zf.Method != zip.Deflate {
			_ = os.Remove(destPath)
			return fmt.Errorf("zip entry %q uses unsupported compression method %d", cleanName, zf.Method)
		}
		if zf.UncompressedSize64 > uint64(maxArchiveBinarySize) {
			_ = os.Remove(destPath)
			return fmt.Errorf("zip entry %q exceeds size limit", cleanName)
		}
		totalBytes += int64(zf.UncompressedSize64)
		if totalBytes > maxArchiveTotalUncompressedSize {
			_ = os.Remove(destPath)
			return fmt.Errorf("zip archive exceeds max uncompressed byte limit (%d)", maxArchiveTotalUncompressedSize)
		}

		if cleanName == wantEntry {
			if isDir {
				_ = os.Remove(destPath)
				return fmt.Errorf("expected binary %q is a directory", wantEntry)
			}
			matchedCount++
			if matchedCount > 1 {
				_ = os.Remove(destPath)
				return fmt.Errorf("duplicate executable entry %q in zip archive", wantEntry)
			}
			if zf.UncompressedSize64 == 0 {
				_ = os.Remove(destPath)
				return fmt.Errorf("executable entry %q is empty", wantEntry)
			}
			rc, oErr := zf.Open()
			if oErr != nil {
				_ = os.Remove(destPath)
				return oErr
			}
			wErr := writeExtractedBinary(destPath, rc, maxArchiveBinarySize, 0o755)
			_ = rc.Close()
			if wErr != nil {
				_ = os.Remove(destPath)
				return wErr
			}
			continue
		}

		if !isDir && path.Base(cleanName) == binName {
			_ = os.Remove(destPath)
			return fmt.Errorf("unexpected extra executable %q found in zip archive", cleanName)
		}
	}

	if matchedCount != 1 {
		_ = os.Remove(destPath)
		return fmt.Errorf("zip archive did not contain expected executable %q", wantEntry)
	}
	return nil
}

func writeExtractedBinary(destPath string, src io.Reader, maxBytes int64, perm os.FileMode) error {
	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(out, io.LimitReader(src, maxBytes+1))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(destPath)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(destPath)
		return closeErr
	}
	if n == 0 {
		_ = os.Remove(destPath)
		return errors.New("extracted executable is empty")
	}
	if n > maxBytes {
		_ = os.Remove(destPath)
		return fmt.Errorf("extracted executable exceeds max size limit (%d bytes)", maxBytes)
	}
	if err := os.Chmod(destPath, perm); err != nil {
		_ = os.Remove(destPath)
		return err
	}
	return nil
}

func verifyStagedBinaryVersion(ctx context.Context, binPath, expectedVersion string) error {
	if _, err := os.Stat(binPath); err != nil {
		return fmt.Errorf("staged binary missing: %w", err)
	}
	runCtx := ctx
	if runCtx == nil {
		runCtx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(runCtx, 10*time.Second)
	defer cancel()

	cmd := exec.CommandContext(runCtx, binPath, "--version")
	out, err := cmd.CombinedOutput()
	if len(out) > maxVersionOutputBytes {
		out = out[:maxVersionOutputBytes]
	}
	text := strings.TrimSpace(string(out))
	if err != nil {
		return fmt.Errorf("staged binary --version failed: %w (%s)", err, text)
	}
	if text == "" {
		return errors.New("staged binary --version produced empty output")
	}
	firstLine := strings.TrimSpace(strings.Split(text, "\n")[0])
	if normalizeVersionTag(firstLine) != normalizeVersionTag(expectedVersion) {
		return fmt.Errorf("staged binary version mismatch: got %q, want %q", firstLine, expectedVersion)
	}
	return nil
}
