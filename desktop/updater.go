package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultUpdateRepo    = "liu-zhengdong/heinote"
	DefaultUpdateAPIBase = "https://api.github.com"
	DefaultUpdateWebBase = "https://github.com"
	DefaultCLIAssetsTag  = "cli-assets"
	maxArchiveBytes      = 128 * 1024 * 1024
	maxInstallerBytes    = 256 * 1024 * 1024
	maxCLIBinaryBytes    = 50 * 1024 * 1024
	maxExtractedFileSize = 64 * 1024 * 1024
)

var (
	ErrLauncherUpdateRequired = errors.New("launcher_update_required")
	ErrInstallerCancelled     = errors.New("installer_cancelled")
)

type ActiveAppRecord struct {
	Version         string    `json:"version"`
	AppDir          string    `json:"appDir"`
	PreviousVersion string    `json:"previousVersion,omitempty"`
	PreviousAppDir  string    `json:"previousAppDir,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type PendingAppRecord struct {
	Version    string    `json:"version"`
	AppDir     string    `json:"appDir"`
	PreparedAt time.Time `json:"preparedAt"`
}

// InstallerRequiredRecord remembers that a specific release version requires a
// newer desktop launcher so periodic silent checks do not re-download the hot
// update archive every 10 minutes.
type InstallerRequiredRecord struct {
	Version            string    `json:"version"`
	MinLauncherVersion string    `json:"minLauncherVersion"`
	RecordedAt         time.Time `json:"recordedAt"`
}

type DesktopAppManifest struct {
	Name               string `json:"name"`
	Version            string `json:"version"`
	MinLauncherVersion string `json:"minLauncherVersion"`
	MinNodeMajor       int    `json:"minNodeMajor"`
}

type ActiveApp struct {
	Version string
	AppDir  string
	Source  string // "bundled" or "hot_update"
}

type UpdateCheckResult struct {
	CurrentVersion     string
	LatestVersion      string
	Tag                string
	HasUpdate          bool
	AppAssetURL        string
	AppAssetSHA256     string
	AppAssetSHA256URL  string
	InstallerAssetName string
	InstallerURL       string
	InstallerSHA256    string
	InstallerSHA256URL string
	ReleasePageURL     string
	NeedsInstallerOnly bool
}

// HasInstallerAsset reports whether the check result contains both a platform
// installer download URL and a SHA-256 verification source.
func (r UpdateCheckResult) HasInstallerAsset() bool {
	return strings.TrimSpace(r.InstallerURL) != "" &&
		(strings.TrimSpace(r.InstallerSHA256) != "" || strings.TrimSpace(r.InstallerSHA256URL) != "")
}

// RefreshPendingUpdate fetches the latest release metadata before acting on a
// user-initiated update click so stale background-check results (for example,
// cached before platform installers finished uploading) never block in-app
// upgrades. When the same version was already marked NeedsInstallerOnly, that
// requirement is preserved on the refreshed result. On transient network error,
// any previously cached update is returned alongside the error for fallback.
func RefreshPendingUpdate(client *http.Client, apiBase, repoSlug, currentAppVersion string, cached *UpdateCheckResult) (UpdateCheckResult, error) {
	fresh, err := CheckForUpdate(client, apiBase, repoSlug, currentAppVersion)
	if err != nil {
		if cached != nil && cached.HasUpdate {
			return *cached, err
		}
		return UpdateCheckResult{}, err
	}
	if fresh.HasUpdate && cached != nil && cached.HasUpdate && cached.NeedsInstallerOnly &&
		CompareSemver(fresh.LatestVersion, cached.LatestVersion) == 0 {
		fresh.NeedsInstallerOnly = true
	}
	return fresh, nil
}

type githubReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Digest             string `json:"digest"`
}

type githubReleaseResponse struct {
	TagName string               `json:"tag_name"`
	HTMLURL string               `json:"html_url"`
	Assets  []githubReleaseAsset `json:"assets"`
}

func updatesRootDir(baseDir string) string {
	return filepath.Join(baseDir, "updates")
}

func activeAppRecordPath(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "active.json")
}

func pendingAppRecordPath(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "pending.json")
}

func installerRequiredRecordPath(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "installer-required.json")
}

func updateVersionsDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "versions")
}

func updateStagingDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "staging")
}

func updateBackupsDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "backups")
}

func updateInstallersDir(baseDir string) string {
	return filepath.Join(updatesRootDir(baseDir), "installers")
}

func normalizeVersion(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

// CompareSemver returns >0 if a > b, <0 if a < b, 0 if equal.
// Mirrors server/update.ts semantics (numeric core + optional prerelease).
func CompareSemver(a, b string) int {
	parse := func(raw string) ([]int, string) {
		cleaned := strings.TrimPrefix(strings.TrimSpace(raw), "v")
		cleaned = strings.TrimPrefix(cleaned, "V")
		core, pre, _ := strings.Cut(cleaned, "-")
		parts := strings.Split(core, ".")
		nums := make([]int, len(parts))
		for i, p := range parts {
			n, _ := strconv.Atoi(p)
			nums[i] = n
		}
		return nums, pre
	}
	an, ap := parse(a)
	bn, bp := parse(b)
	maxLen := len(an)
	if len(bn) > maxLen {
		maxLen = len(bn)
	}
	for i := 0; i < maxLen; i++ {
		av, bv := 0, 0
		if i < len(an) {
			av = an[i]
		}
		if i < len(bn) {
			bv = bn[i]
		}
		if av != bv {
			if av > bv {
				return 1
			}
			return -1
		}
	}
	if ap == bp {
		return 0
	}
	if ap == "" {
		return 1 // stable beats prerelease
	}
	if bp == "" {
		return -1
	}
	if ap > bp {
		return 1
	}
	return -1
}

func IsNewerVersion(candidate, current string) bool {
	return CompareSemver(candidate, current) > 0
}

func ReadAppVersionFromDir(appDir, fallback string) string {
	raw, err := os.ReadFile(filepath.Join(appDir, "package.json"))
	if err != nil {
		return normalizeVersion(fallback)
	}
	var pkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil || strings.TrimSpace(pkg.Version) == "" {
		return normalizeVersion(fallback)
	}
	return normalizeVersion(pkg.Version)
}

func LoadActiveAppRecord(baseDir string) (*ActiveAppRecord, error) {
	raw, err := os.ReadFile(activeAppRecordPath(baseDir))
	if err != nil {
		return nil, err
	}
	var rec ActiveAppRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func SaveActiveAppRecord(baseDir string, rec ActiveAppRecord) error {
	if err := os.MkdirAll(updatesRootDir(baseDir), 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := activeAppRecordPath(baseDir) + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, activeAppRecordPath(baseDir))
}

func LoadPendingAppRecord(baseDir string) (*PendingAppRecord, error) {
	raw, err := os.ReadFile(pendingAppRecordPath(baseDir))
	if err != nil {
		return nil, err
	}
	var rec PendingAppRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func SavePendingAppRecord(baseDir string, rec PendingAppRecord) error {
	if err := os.MkdirAll(updatesRootDir(baseDir), 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := pendingAppRecordPath(baseDir) + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, pendingAppRecordPath(baseDir))
}

func ClearPendingAppRecord(baseDir string) {
	_ = os.Remove(pendingAppRecordPath(baseDir))
}

func writeJSONRecordAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func LoadInstallerRequiredRecord(baseDir string) (*InstallerRequiredRecord, error) {
	raw, err := os.ReadFile(installerRequiredRecordPath(baseDir))
	if err != nil {
		return nil, err
	}
	var rec InstallerRequiredRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func SaveInstallerRequiredRecord(baseDir string, rec InstallerRequiredRecord) error {
	rec.Version = normalizeVersion(rec.Version)
	rec.MinLauncherVersion = normalizeVersion(rec.MinLauncherVersion)
	return writeJSONRecordAtomic(installerRequiredRecordPath(baseDir), rec)
}

func ClearInstallerRequiredRecord(baseDir string) {
	_ = os.Remove(installerRequiredRecordPath(baseDir))
}

// IsInstallerRequiredForVersion reports whether targetVersion was already
// verified on disk to require a launcher newer than launcherVersion.
func IsInstallerRequiredForVersion(baseDir, targetVersion, launcherVersion string) bool {
	rec, err := LoadInstallerRequiredRecord(baseDir)
	if err != nil || rec == nil {
		return false
	}
	target := normalizeVersion(targetVersion)
	if target == "" || rec.Version == "" || CompareSemver(rec.Version, target) != 0 {
		return false
	}
	if rec.MinLauncherVersion == "" || strings.TrimSpace(launcherVersion) == "" {
		return false
	}
	return CompareSemver(launcherVersion, rec.MinLauncherVersion) < 0
}

// syncInstallerRequirement applies cached/persisted NeedsInstallerOnly state to
// a fresh update check and cleans up stale persisted markers once superseded or
// satisfied by a newer launcher.
func syncInstallerRequirement(baseDir, launcherVersion string, res *UpdateCheckResult, cached *UpdateCheckResult) {
	if res == nil || !res.HasUpdate {
		ClearInstallerRequiredRecord(baseDir)
		return
	}
	if cached != nil && cached.HasUpdate && cached.NeedsInstallerOnly &&
		CompareSemver(res.LatestVersion, cached.LatestVersion) == 0 {
		res.NeedsInstallerOnly = true
		return
	}
	if IsInstallerRequiredForVersion(baseDir, res.LatestVersion, launcherVersion) {
		res.NeedsInstallerOnly = true
		return
	}
	if !res.NeedsInstallerOnly {
		ClearInstallerRequiredRecord(baseDir)
	}
}

func readDesktopAppManifest(appDir string) (DesktopAppManifest, error) {
	raw, err := os.ReadFile(filepath.Join(appDir, "desktop-app-manifest.json"))
	if err != nil {
		return DesktopAppManifest{}, err
	}
	var manifest DesktopAppManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return DesktopAppManifest{}, err
	}
	return manifest, nil
}

// IsStagedAppReady verifies that an already-extracted hot-update directory is
// complete, matches expectedVersion (when given), and is compatible with
// launcherVersion.
func IsStagedAppReady(appDir, expectedVersion, launcherVersion string) (DesktopAppManifest, bool) {
	if strings.TrimSpace(appDir) == "" {
		return DesktopAppManifest{}, false
	}
	for _, rel := range []string{
		filepath.Join("server", "index.mjs"),
		filepath.Join("dist", "index.html"),
		"package.json",
		"desktop-app-manifest.json",
	} {
		if !fileExists(filepath.Join(appDir, rel)) {
			return DesktopAppManifest{}, false
		}
	}
	manifest, err := readDesktopAppManifest(appDir)
	if err != nil {
		return DesktopAppManifest{}, false
	}
	if manifest.MinLauncherVersion != "" && launcherVersion != "" && CompareSemver(launcherVersion, manifest.MinLauncherVersion) < 0 {
		return manifest, false
	}
	if expected := normalizeVersion(expectedVersion); expected != "" {
		actual := ReadAppVersionFromDir(appDir, manifest.Version)
		if CompareSemver(actual, expected) != 0 {
			return manifest, false
		}
	}
	return manifest, true
}

// ResolveActiveApp picks between the installer-bundled app directory, any
// previously applied hot-update directory, and any pre-downloaded pending
// hot-update ready to take effect on next launch. If the user manually
// installed a newer full installer, the newer bundled app automatically wins.
func ResolveActiveApp(baseDir, bundledAppDir, bundledVersion string) ActiveApp {
	bundledVer := ReadAppVersionFromDir(bundledAppDir, bundledVersion)
	selected := ActiveApp{
		Version: bundledVer,
		AppDir:  bundledAppDir,
		Source:  "bundled",
	}

	if rec, err := LoadActiveAppRecord(baseDir); err == nil && rec != nil && rec.AppDir != "" {
		entry := filepath.Join(rec.AppDir, "server", "index.mjs")
		if fileExists(entry) && IsNewerVersion(rec.Version, bundledVer) {
			selected = ActiveApp{
				Version: normalizeVersion(rec.Version),
				AppDir:  rec.AppDir,
				Source:  "hot_update",
			}
		} else {
			// Bundled installer is newer or hot-update dir vanished: clear stale pointer.
			_ = os.Remove(activeAppRecordPath(baseDir))
		}
	}

	if pending, err := LoadPendingAppRecord(baseDir); err == nil && pending != nil && pending.AppDir != "" {
		pendingVer := normalizeVersion(pending.Version)
		if _, ok := IsStagedAppReady(pending.AppDir, pendingVer, Version); ok && IsNewerVersion(pendingVer, selected.Version) {
			prevDir := selected.AppDir
			prevVer := selected.Version
			_ = SaveActiveAppRecord(baseDir, ActiveAppRecord{
				Version:         pendingVer,
				AppDir:          pending.AppDir,
				PreviousVersion: prevVer,
				PreviousAppDir:  prevDir,
				UpdatedAt:       time.Now().UTC(),
			})
			ClearPendingAppRecord(baseDir)
			PruneOldUpdateVersions(baseDir, pending.AppDir, prevDir)
			return ActiveApp{
				Version: pendingVer,
				AppDir:  pending.AppDir,
				Source:  "hot_update",
			}
		}
		// Pending update is already superseded, incompatible, or vanished.
		ClearPendingAppRecord(baseDir)
	}

	return selected
}

func expectedInstallerSuffix(goos, goarch string) string {
	switch goos {
	case "windows":
		return "-win-x64.exe"
	case "darwin":
		if goarch == "arm64" {
			return "-macos-arm64.dmg"
		}
		return "-macos-x64.dmg"
	default:
		return ""
	}
}

func expectedInstallerAssetName(tag, goos, goarch string) string {
	switch goos {
	case "windows":
		return fmt.Sprintf("HeiNote-Setup-%s-win-x64.exe", tag)
	case "darwin":
		if goarch == "arm64" {
			return fmt.Sprintf("HeiNote-%s-macos-arm64.dmg", tag)
		}
		return fmt.Sprintf("HeiNote-%s-macos-x64.dmg", tag)
	default:
		return ""
	}
}

func parseTagFromReleaseLocation(location string) string {
	const marker = "/releases/tag/"
	idx := strings.Index(location, marker)
	if idx < 0 {
		return ""
	}
	tag := location[idx+len(marker):]
	if q := strings.IndexAny(tag, "?#/"); q >= 0 {
		tag = tag[:q]
	}
	return strings.TrimSpace(tag)
}

// checkUpdateViaWebRedirect resolves the latest release tag via GitHub's
// /releases/latest HTTP 302 redirect. Unlike api.github.com, this endpoint is
// not subject to the 60 req/hr unauthenticated IP rate limit that frequently
// returns HTTP 403 behind shared corporate proxies.
func checkUpdateViaWebRedirect(client *http.Client, webBase, repoSlug, currentAppVersion string) (UpdateCheckResult, error) {
	base := strings.TrimRight(strings.TrimSpace(webBase), "/")
	if base == "" {
		base = DefaultUpdateWebBase
	}
	noRedirect := *client
	noRedirect.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}

	latestURL := fmt.Sprintf("%s/%s/releases/latest", base, repoSlug)
	req, err := http.NewRequest(http.MethodHead, latestURL, nil)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)

	resp, err := noRedirect.Do(req)
	if err != nil {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败（请确认网络或系统代理）: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return UpdateCheckResult{CurrentVersion: normalizeVersion(currentAppVersion)}, fmt.Errorf("暂无已发布的版本")
	}
	if resp.StatusCode < 300 || resp.StatusCode >= 400 {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败：服务器返回 HTTP %d", resp.StatusCode)
	}

	tag := parseTagFromReleaseLocation(resp.Header.Get("Location"))
	if tag == "" {
		return UpdateCheckResult{}, errors.New("检查更新失败：无法解析最新版本号")
	}

	latest := normalizeVersion(tag)
	current := normalizeVersion(currentAppVersion)
	dlBase := fmt.Sprintf("%s/%s/releases/download/%s", base, repoSlug, tag)
	appName := fmt.Sprintf("heinote-desktop-app-%s.tar.gz", tag)
	installerName := expectedInstallerAssetName(tag, runtime.GOOS, runtime.GOARCH)

	result := UpdateCheckResult{
		CurrentVersion:    current,
		LatestVersion:     latest,
		Tag:               tag,
		HasUpdate:         IsNewerVersion(latest, current),
		AppAssetURL:       dlBase + "/" + appName,
		AppAssetSHA256URL: dlBase + "/" + appName + ".sha256",
		ReleasePageURL:    fmt.Sprintf("%s/%s/releases/tag/%s", base, repoSlug, tag),
	}
	if installerName != "" {
		result.InstallerAssetName = installerName
		result.InstallerURL = dlBase + "/" + installerName
		result.InstallerSHA256URL = dlBase + "/" + installerName + ".sha256"
	}
	return result, nil
}

func CheckForUpdate(client *http.Client, apiBase, repoSlug, currentAppVersion string) (UpdateCheckResult, error) {
	trimmedBase := strings.TrimRight(strings.TrimSpace(apiBase), "/")
	if strings.TrimSpace(repoSlug) == "" {
		repoSlug = DefaultUpdateRepo
	}
	if trimmedBase == "" || strings.EqualFold(trimmedBase, DefaultUpdateAPIBase) {
		if res, err := checkUpdateViaWebRedirect(client, DefaultUpdateWebBase, repoSlug, currentAppVersion); err == nil {
			return res, nil
		}
		trimmedBase = DefaultUpdateAPIBase
	}
	return checkUpdateViaAPI(client, trimmedBase, repoSlug, currentAppVersion)
}

func checkUpdateViaAPI(client *http.Client, apiBase, repoSlug, currentAppVersion string) (UpdateCheckResult, error) {
	endpoint := fmt.Sprintf("%s/repos/%s/releases/latest", strings.TrimRight(apiBase, "/"), repoSlug)
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := client.Do(req)
	if err != nil {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败（请确认网络或系统代理）: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return UpdateCheckResult{CurrentVersion: normalizeVersion(currentAppVersion)}, fmt.Errorf("暂无已发布的版本")
	}
	if resp.StatusCode != http.StatusOK {
		return UpdateCheckResult{}, fmt.Errorf("检查更新失败：服务器返回 HTTP %d", resp.StatusCode)
	}

	var rel githubReleaseResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4*1024*1024)).Decode(&rel); err != nil {
		return UpdateCheckResult{}, fmt.Errorf("解析版本信息失败: %w", err)
	}

	latest := normalizeVersion(rel.TagName)
	current := normalizeVersion(currentAppVersion)
	result := UpdateCheckResult{
		CurrentVersion: current,
		LatestVersion:  latest,
		Tag:            rel.TagName,
		HasUpdate:      IsNewerVersion(latest, current),
		ReleasePageURL: rel.HTMLURL,
	}

	installerSuffix := expectedInstallerSuffix(runtime.GOOS, runtime.GOARCH)
	for _, asset := range rel.Assets {
		name := asset.Name
		if strings.HasPrefix(name, "heinote-desktop-app-") && strings.HasSuffix(name, ".tar.gz") {
			result.AppAssetURL = asset.BrowserDownloadURL
			if strings.HasPrefix(strings.ToLower(asset.Digest), "sha256:") {
				result.AppAssetSHA256 = strings.ToLower(strings.TrimPrefix(asset.Digest, "sha256:"))
			}
		} else if strings.HasPrefix(name, "heinote-desktop-app-") && strings.HasSuffix(name, ".tar.gz.sha256") {
			result.AppAssetSHA256URL = asset.BrowserDownloadURL
		} else if installerSuffix != "" && strings.HasSuffix(name, installerSuffix) {
			result.InstallerAssetName = name
			result.InstallerURL = asset.BrowserDownloadURL
			if strings.HasPrefix(strings.ToLower(asset.Digest), "sha256:") {
				result.InstallerSHA256 = strings.ToLower(strings.TrimPrefix(asset.Digest, "sha256:"))
			}
		} else if installerSuffix != "" && strings.HasSuffix(name, installerSuffix+".sha256") {
			result.InstallerSHA256URL = asset.BrowserDownloadURL
		}
	}
	if result.HasUpdate && result.AppAssetURL == "" {
		result.NeedsInstallerOnly = true
	}
	return result, nil
}

func fetchAssetSHA256(client *http.Client, inlineSHA, shaURL string) (string, error) {
	if s := strings.TrimSpace(inlineSHA); len(s) == 64 {
		return strings.ToLower(s), nil
	}
	if strings.TrimSpace(shaURL) == "" {
		return "", errors.New("该版本未提供 SHA-256 校验文件，已拒绝自动更新")
	}
	req, err := http.NewRequest(http.MethodGet, shaURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("下载校验文件失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载校验文件失败：HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return "", err
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || len(fields[0]) != 64 {
		return "", errors.New("SHA-256 校验文件格式无效")
	}
	return strings.ToLower(fields[0]), nil
}

func fetchExpectedSHA256(client *http.Client, check UpdateCheckResult) (string, error) {
	return fetchAssetSHA256(client, check.AppAssetSHA256, check.AppAssetSHA256URL)
}

func sanitizeInstallerFileName(name, latestVersion string) string {
	base := filepath.Base(strings.TrimSpace(name))
	if base == "" || base == "." || base == string(os.PathSeparator) {
		suffix := expectedInstallerSuffix(runtime.GOOS, runtime.GOARCH)
		if suffix == "" {
			suffix = ".bin"
		}
		ver := normalizeVersion(latestVersion)
		if ver == "" {
			ver = "latest"
		}
		base = "HeiNote-Setup-v" + ver + suffix
	}
	return strings.NewReplacer("/", "_", "\\", "_", ":", "_", "..", "_").Replace(base)
}

func fileMatchesSHA256(path, expectedSHA string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return hex.EncodeToString(h.Sum(nil)) == expectedSHA
}

// DownloadInstallerUpdate downloads the platform installer (.exe on Windows,
// .dmg on macOS), strictly verifies its SHA-256 digest, and stores it under
// updates/installers/. If a matching verified installer is already cached, it
// reuses it without re-downloading.
func DownloadInstallerUpdate(client *http.Client, baseDir string, check UpdateCheckResult) (string, error) {
	if strings.TrimSpace(check.InstallerURL) == "" {
		return "", errors.New("当前平台暂无可用的安装包资源")
	}
	expectedSHA, err := fetchAssetSHA256(client, check.InstallerSHA256, check.InstallerSHA256URL)
	if err != nil {
		return "", err
	}

	installersDir := updateInstallersDir(baseDir)
	if err := os.MkdirAll(installersDir, 0o755); err != nil {
		return "", err
	}
	fileName := sanitizeInstallerFileName(check.InstallerAssetName, check.LatestVersion)
	finalPath := filepath.Join(installersDir, fileName)
	if fileMatchesSHA256(finalPath, expectedSHA) {
		return finalPath, nil
	}
	partPath := finalPath + ".part"
	_ = os.Remove(partPath)

	req, err := http.NewRequest(http.MethodGet, check.InstallerURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("下载安装包失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载安装包失败：HTTP %d", resp.StatusCode)
	}

	outFile, err := os.OpenFile(partPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700)
	if err != nil {
		return "", err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(outFile, hasher), io.LimitReader(resp.Body, maxInstallerBytes+1))
	closeErr := outFile.Close()
	if copyErr != nil {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("写入安装包失败: %w", copyErr)
	}
	if closeErr != nil {
		_ = os.Remove(partPath)
		return "", closeErr
	}
	if written > maxInstallerBytes {
		_ = os.Remove(partPath)
		return "", errors.New("安装包超过体积上限")
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("安装包 SHA-256 校验不匹配（期望 %s，实际 %s）", expectedSHA[:12], actualSHA[:12])
	}

	_ = os.Remove(finalPath)
	if err := os.Rename(partPath, finalPath); err != nil {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("落盘安装包失败: %w", err)
	}
	pruneFilesByMtime(installersDir, 2)
	return finalPath, nil
}

// DownloadAndStageAppUpdate downloads, verifies SHA-256, extracts safely, validates
// manifest compatibility with the current launcher, and moves the ready bundle into
// updates/versions/<version>/.
func DownloadAndStageAppUpdate(client *http.Client, baseDir string, check UpdateCheckResult, launcherVersion string) (string, DesktopAppManifest, error) {
	if check.AppAssetURL == "" {
		return "", DesktopAppManifest{}, ErrLauncherUpdateRequired
	}
	if versionLabel := normalizeVersion(check.LatestVersion); versionLabel != "" {
		existingDir := filepath.Join(updateVersionsDir(baseDir), versionLabel)
		if manifest, ok := IsStagedAppReady(existingDir, versionLabel, launcherVersion); ok {
			return existingDir, manifest, nil
		}
	}
	expectedSHA, err := fetchExpectedSHA256(client, check)
	if err != nil {
		return "", DesktopAppManifest{}, err
	}

	staging := updateStagingDir(baseDir)
	_ = os.RemoveAll(staging)
	if err := os.MkdirAll(staging, 0o755); err != nil {
		return "", DesktopAppManifest{}, err
	}
	defer os.RemoveAll(staging)

	archivePath := filepath.Join(staging, "app.tar.gz")
	req, err := http.NewRequest(http.MethodGet, check.AppAssetURL, nil)
	if err != nil {
		return "", DesktopAppManifest{}, err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	resp, err := client.Do(req)
	if err != nil {
		return "", DesktopAppManifest{}, fmt.Errorf("下载更新包失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", DesktopAppManifest{}, fmt.Errorf("下载更新包失败：HTTP %d", resp.StatusCode)
	}

	outFile, err := os.Create(archivePath)
	if err != nil {
		return "", DesktopAppManifest{}, err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(outFile, hasher), io.LimitReader(resp.Body, maxArchiveBytes+1))
	closeErr := outFile.Close()
	if copyErr != nil {
		return "", DesktopAppManifest{}, fmt.Errorf("写入更新包失败: %w", copyErr)
	}
	if closeErr != nil {
		return "", DesktopAppManifest{}, closeErr
	}
	if written > maxArchiveBytes {
		return "", DesktopAppManifest{}, errors.New("更新包超过体积上限")
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA {
		return "", DesktopAppManifest{}, fmt.Errorf("更新包 SHA-256 校验不匹配（期望 %s，实际 %s）", expectedSHA[:12], actualSHA[:12])
	}

	extractDir := filepath.Join(staging, "extracted")
	if err := extractTarGzSafely(archivePath, extractDir); err != nil {
		return "", DesktopAppManifest{}, fmt.Errorf("解压更新包失败: %w", err)
	}

	// Verify essential runtime files exist.
	for _, rel := range []string{
		filepath.Join("server", "index.mjs"),
		filepath.Join("dist", "index.html"),
		"package.json",
		"desktop-app-manifest.json",
	} {
		if !fileExists(filepath.Join(extractDir, rel)) {
			return "", DesktopAppManifest{}, fmt.Errorf("更新包缺少必要文件: %s", rel)
		}
	}

	manifestRaw, err := os.ReadFile(filepath.Join(extractDir, "desktop-app-manifest.json"))
	if err != nil {
		return "", DesktopAppManifest{}, fmt.Errorf("读取更新清单失败: %w", err)
	}
	var manifest DesktopAppManifest
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		return "", DesktopAppManifest{}, fmt.Errorf("解析更新清单失败: %w", err)
	}
	if manifest.MinLauncherVersion != "" && CompareSemver(launcherVersion, manifest.MinLauncherVersion) < 0 {
		return "", manifest, ErrLauncherUpdateRequired
	}

	versionLabel := normalizeVersion(check.LatestVersion)
	if versionLabel == "" {
		versionLabel = normalizeVersion(manifest.Version)
	}
	versionsDir := updateVersionsDir(baseDir)
	if err := os.MkdirAll(versionsDir, 0o755); err != nil {
		return "", manifest, err
	}
	targetDir := filepath.Join(versionsDir, versionLabel)
	_ = os.RemoveAll(targetDir)
	if err := os.Rename(extractDir, targetDir); err != nil {
		return "", manifest, fmt.Errorf("落盘新版本失败: %w", err)
	}
	return targetDir, manifest, nil
}

func extractTarGzSafely(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	cleanDest := filepath.Clean(destDir) + string(os.PathSeparator)

	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		name := filepath.Clean(strings.TrimPrefix(hdr.Name, "./"))
		if name == "." || name == "" {
			continue
		}
		if filepath.IsAbs(name) || strings.HasPrefix(name, "..") {
			return fmt.Errorf("非法归档路径: %s", hdr.Name)
		}
		target := filepath.Join(destDir, name)
		if !strings.HasPrefix(filepath.Clean(target)+string(os.PathSeparator), cleanDest) && filepath.Clean(target) != filepath.Clean(destDir) {
			return fmt.Errorf("归档路径越界: %s", hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size > maxExtractedFileSize {
				return fmt.Errorf("归档单文件过大: %s", hdr.Name)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, io.LimitReader(tr, maxExtractedFileSize+1))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		case tar.TypeSymlink, tar.TypeLink:
			return fmt.Errorf("更新包不允许包含符号链接: %s", hdr.Name)
		}
	}
	return nil
}

// BackupSQLiteBeforeUpdate copies notes.sqlite from the default data directory
// after the old server has stopped cleanly, keeping the newest 3 backups.
func BackupSQLiteBeforeUpdate(baseDir, targetVersion string) error {
	return BackupSQLiteFromDir(baseDir, dataDirPath(baseDir), targetVersion)
}

// BackupSQLiteFromDir copies notes.sqlite from dataDir into baseDir/updates/backups
// after the old server has stopped cleanly, keeping the newest 3 backups.
func BackupSQLiteFromDir(baseDir, dataDir, targetVersion string) error {
	if strings.TrimSpace(dataDir) == "" {
		dataDir = dataDirPath(baseDir)
	}
	src := filepath.Join(dataDir, "notes.sqlite")
	if !fileExists(src) {
		return nil
	}
	backupDir := updateBackupsDir(baseDir)
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return err
	}
	stamp := time.Now().UTC().Format("20060102-150405")
	safeVer := strings.NewReplacer("/", "_", "\\", "_", ":", "_").Replace(normalizeVersion(targetVersion))
	dst := filepath.Join(backupDir, fmt.Sprintf("notes-pre-%s-%s.sqlite", safeVer, stamp))

	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	pruneFilesByMtime(backupDir, 3)
	return nil
}

func pruneFilesByMtime(dir string, keep int) {
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) <= keep {
		return
	}
	type item struct {
		path  string
		mtime time.Time
	}
	var items []item
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, item{path: filepath.Join(dir, e.Name()), mtime: info.ModTime()})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mtime.After(items[j].mtime) })
	for i := keep; i < len(items); i++ {
		_ = os.Remove(items[i].path)
	}
}

func PruneOldUpdateVersions(baseDir string, keepDirs ...string) {
	versionsDir := updateVersionsDir(baseDir)
	entries, err := os.ReadDir(versionsDir)
	if err != nil {
		return
	}
	keep := make(map[string]bool)
	for _, d := range keepDirs {
		if d != "" {
			keep[filepath.Clean(d)] = true
		}
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		full := filepath.Clean(filepath.Join(versionsDir, e.Name()))
		if !keep[full] {
			_ = os.RemoveAll(full)
		}
	}
}

// CLIAssetName returns the canonical heinote CLI release asset filename for the
// given version and platform, or "" when the version or platform is unsupported.
func CLIAssetName(version, goos, goarch string) string {
	ver := normalizeVersion(version)
	if ver == "" {
		return ""
	}
	osName := strings.ToLower(strings.TrimSpace(goos))
	archName := strings.ToLower(strings.TrimSpace(goarch))
	switch osName + "-" + archName {
	case "darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64", "windows-amd64", "windows-arm64":
	default:
		return ""
	}
	ext := ""
	if osName == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("heinote-cli-v%s-%s-%s%s", ver, osName, archName, ext)
}

func resolveCLIWebBase(updateAPIBase string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(updateAPIBase), "/")
	if trimmed == "" || strings.EqualFold(trimmed, DefaultUpdateAPIBase) {
		return DefaultUpdateWebBase
	}
	return trimmed
}

func cliReleaseBases(webBase, repoSlug, tag string) []string {
	base := strings.TrimRight(strings.TrimSpace(webBase), "/")
	if base == "" {
		base = DefaultUpdateWebBase
	}
	repo := strings.TrimSpace(repoSlug)
	if repo == "" {
		repo = DefaultUpdateRepo
	}
	return []string{
		fmt.Sprintf("%s/%s/releases/download/%s", base, repo, DefaultCLIAssetsTag),
		fmt.Sprintf("%s/%s/releases/download/%s", base, repo, tag),
	}
}

func parseSHA256Text(raw []byte) (string, error) {
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || len(fields[0]) != 64 {
		return "", errors.New("SHA-256 校验文件格式无效")
	}
	for _, r := range fields[0] {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')) {
			return "", errors.New("SHA-256 校验文件格式无效")
		}
	}
	return strings.ToLower(fields[0]), nil
}

// HasLocalCLIBinary reports whether dir already contains a usable CLI binary for
// the given version and platform. When a sidecar .sha256 file is present, the
// binary's digest must match it; bundled binaries without a sidecar file are
// accepted whenever non-empty.
func HasLocalCLIBinary(dir, version, goos, goarch string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	asset := CLIAssetName(version, goos, goarch)
	if asset == "" {
		return false
	}
	binPath := filepath.Join(dir, asset)
	info, err := os.Stat(binPath)
	if err != nil || info.IsDir() || info.Size() <= 0 {
		return false
	}
	shaPath := binPath + ".sha256"
	if shaRaw, err := os.ReadFile(shaPath); err == nil {
		expected, err := parseSHA256Text(shaRaw)
		if err != nil {
			return false
		}
		return fileMatchesSHA256(binPath, expected)
	}
	return true
}

// ResolveHostCLITargetDir selects where the desktop launcher should persist a
// prefetched host CLI binary: inside `<appDir>/cli` for writable hot-update
// bundles, or `DATA_DIR/cli-cache/v<version>` when running from a read-only
// installed app bundle.
func ResolveHostCLITargetDir(baseDir, appDir, dataDir, version string) string {
	ver := normalizeVersion(version)
	cleanApp := filepath.Clean(strings.TrimSpace(appDir))
	cleanUpdates := filepath.Clean(updatesRootDir(baseDir))
	if cleanApp != "" && cleanUpdates != "" {
		prefix := cleanUpdates + string(os.PathSeparator)
		if strings.HasPrefix(cleanApp, prefix) {
			return filepath.Join(cleanApp, "cli")
		}
	}
	if strings.TrimSpace(dataDir) == "" {
		dataDir = dataDirPath(baseDir)
	}
	return filepath.Join(dataDir, "cli-cache", "v"+ver)
}

// EnsureLocalCLICached ensures targetDir contains a SHA-256-verified heinote
// CLI binary for version + platform. If already present, it performs zero
// network calls; otherwise it fetches from the dedicated `cli-assets` release
// (falling back to the version tag only on HTTP 404) using the proxy-aware
// desktop HTTP client.
func EnsureLocalCLICached(client *http.Client, targetDir, webBase, repoSlug, version, goos, goarch string) (string, error) {
	ver := normalizeVersion(version)
	asset := CLIAssetName(ver, goos, goarch)
	if asset == "" {
		return "", fmt.Errorf("不支持的 CLI 平台或版本号 (%s %s/%s)", version, goos, goarch)
	}
	if strings.TrimSpace(targetDir) == "" {
		return "", errors.New("未指定本地 CLI 缓存目录")
	}
	binPath := filepath.Join(targetDir, asset)
	if HasLocalCLIBinary(targetDir, ver, goos, goarch) {
		return binPath, nil
	}
	if client == nil {
		client = NewUpdateHTTPClient(90*time.Second, "")
	}

	tag := "v" + ver
	bases := cliReleaseBases(webBase, repoSlug, tag)

	var expectedSHA string
	var winningBase string
	for _, base := range bases {
		shaURL := base + "/" + asset + ".sha256"
		req, err := http.NewRequest(http.MethodGet, shaURL, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("User-Agent", "heinote-desktop/"+Version)
		resp, err := client.Do(req)
		if err != nil {
			return "", fmt.Errorf("获取 CLI 校验文件失败: %w", err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound {
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return "", fmt.Errorf("获取 CLI 校验文件失败：HTTP %d", resp.StatusCode)
		}
		if readErr != nil {
			return "", fmt.Errorf("读取 CLI 校验文件失败: %w", readErr)
		}
		parsed, err := parseSHA256Text(raw)
		if err != nil {
			return "", err
		}
		expectedSHA = parsed
		winningBase = base
		break
	}
	if expectedSHA == "" {
		return "", fmt.Errorf("上游尚未发布 %s 的 CLI 校验文件（%s）", tag, asset)
	}

	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return "", err
	}
	binURL := winningBase + "/" + asset
	req, err := http.NewRequest(http.MethodGet, binURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "heinote-desktop/"+Version)
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("下载 CLI 二进制失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载 CLI 二进制失败：HTTP %d", resp.StatusCode)
	}

	partPath := fmt.Sprintf("%s.part-%d", binPath, time.Now().UnixNano())
	outFile, err := os.OpenFile(partPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return "", err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(outFile, hasher), io.LimitReader(resp.Body, maxCLIBinaryBytes+1))
	closeErr := outFile.Close()
	if copyErr != nil {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("写入 CLI 二进制失败: %w", copyErr)
	}
	if closeErr != nil {
		_ = os.Remove(partPath)
		return "", closeErr
	}
	if written == 0 {
		_ = os.Remove(partPath)
		return "", errors.New("CLI 二进制为空")
	}
	if written > maxCLIBinaryBytes {
		_ = os.Remove(partPath)
		return "", errors.New("CLI 二进制超过体积上限")
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("CLI 二进制 SHA-256 校验不匹配（期望 %s，实际 %s）", expectedSHA[:12], actualSHA[:12])
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(partPath, 0o755)
	}

	_ = os.Remove(binPath)
	if err := os.Rename(partPath, binPath); err != nil {
		_ = os.Remove(partPath)
		return "", fmt.Errorf("落盘 CLI 二进制失败: %w", err)
	}

	shaPath := binPath + ".sha256"
	shaTmp := fmt.Sprintf("%s.part-%d", shaPath, time.Now().UnixNano())
	if err := os.WriteFile(shaTmp, []byte(fmt.Sprintf("%s  %s\n", expectedSHA, asset)), 0o644); err == nil {
		_ = os.Remove(shaPath)
		if err := os.Rename(shaTmp, shaPath); err != nil {
			_ = os.Remove(shaTmp)
		}
	}
	return binPath, nil
}
