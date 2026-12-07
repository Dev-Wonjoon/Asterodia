package engine

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

type engineBuild struct {
	Version      string `json:"version"`
	Tag          string `json:"tag"`
	URL          string `json:"url"`
	SHA256       string `json:"sha256"`
	ChecksumsURL string `json:"checksumsURL"`
}

type releaseSource struct{ API, Download, Raw, Checksums string }

func updateSource(name string) (releaseSource, error) {
	switch name {
	case "yt-dlp":
		return releaseSource{"https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest", "https://github.com/yt-dlp/yt-dlp/releases/download/", "https://raw.githubusercontent.com/yt-dlp/yt-dlp/", "SHA2-256SUMS"}, nil
	case "gallery-dl":
		return releaseSource{"https://codeberg.org/api/v1/repos/mikf/gallery-dl/releases/latest", "https://codeberg.org/mikf/gallery-dl/releases/download/", "https://codeberg.org/mikf/gallery-dl/raw/tag/", "SHA256SUMS"}, nil
	}
	return releaseSource{}, fmt.Errorf("독립 업데이트를 지원하지 않는 엔진: %s", name)
}

var engineVersionPattern = regexp.MustCompile(`^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$`)

func (build engineBuild) validate(name string) error {
	source, err := updateSource(name)
	if err != nil {
		return err
	}
	tag := build.Version
	if name == "gallery-dl" {
		tag = "v" + tag
	}
	digest, err := hex.DecodeString(build.SHA256)
	if !engineVersionPattern.MatchString(build.Version) || build.Tag != tag || err != nil || len(digest) != 32 || build.SHA256 != strings.ToLower(build.SHA256) ||
		build.URL != source.Download+tag+"/"+name+".exe" || build.ChecksumsURL != source.Download+tag+"/"+source.Checksums {
		return fmt.Errorf("%s 업데이트 출처·버전·체크섬 정보가 올바르지 않습니다", name)
	}
	return nil
}

// Metadata and checksums always come from the engine's official HTTPS origin.
func readReleaseData(ctx context.Context, address string) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	if request.URL.Scheme != "https" {
		return nil, fmt.Errorf("HTTPS 주소가 필요합니다")
	}
	request.Header.Set("User-Agent", "Asterodia")
	client := &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if req.URL.Scheme != "https" || len(via) >= 10 {
			return fmt.Errorf("업데이트 리다이렉트가 올바르지 않습니다")
		}
		return nil
	}}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("업데이트 조회 HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 2<<20+1))
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || len(data) > 2<<20 {
		return nil, fmt.Errorf("업데이트 정보 크기가 올바르지 않습니다")
	}
	return data, nil
}

func parseEngineRelease(name string, data []byte) (engineBuild, error) {
	source, err := updateSource(name)
	if err != nil {
		return engineBuild{}, err
	}
	var release struct {
		Tag        string `json:"tag_name"`
		Draft      bool   `json:"draft"`
		Prerelease bool   `json:"prerelease"`
		Assets     []struct {
			Name string `json:"name"`
			URL  string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err = json.Unmarshal(data, &release); err != nil {
		return engineBuild{}, err
	}
	version := release.Tag
	if name == "gallery-dl" {
		version = strings.TrimPrefix(version, "v")
	}
	if release.Draft || release.Prerelease || !engineVersionPattern.MatchString(version) {
		return engineBuild{}, fmt.Errorf("최신 안정 버전을 확인하지 못했습니다")
	}
	build := engineBuild{Version: version, Tag: release.Tag}
	for _, asset := range release.Assets {
		switch asset.Name {
		case name + ".exe":
			if build.URL != "" {
				return engineBuild{}, fmt.Errorf("업데이트 파일이 중복됐습니다")
			}
			build.URL = asset.URL
		case source.Checksums:
			if build.ChecksumsURL != "" {
				return engineBuild{}, fmt.Errorf("체크섬 파일이 중복됐습니다")
			}
			build.ChecksumsURL = asset.URL
		}
	}
	// Validate the exact origin and tag before fetching any returned URL.
	build.SHA256 = strings.Repeat("0", 64)
	if err = build.validate(name); err != nil {
		return engineBuild{}, err
	}
	return build, nil
}

func engineChecksum(data []byte, filename string) (string, error) {
	digest := ""
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || strings.TrimPrefix(fields[1], "*") != filename {
			continue
		}
		value, err := hex.DecodeString(fields[0])
		if err != nil || len(value) != 32 || digest != "" {
			return "", fmt.Errorf("엔진 SHA-256 목록이 올바르지 않습니다")
		}
		digest = strings.ToLower(fields[0])
	}
	if digest == "" {
		return "", fmt.Errorf("공식 체크섬 목록에 %s가 없습니다", filename)
	}
	return digest, nil
}

func latestEngineBuild(ctx context.Context, name string) (engineBuild, error) {
	source, err := updateSource(name)
	if err != nil {
		return engineBuild{}, err
	}
	data, err := readReleaseData(ctx, source.API)
	if err != nil {
		return engineBuild{}, err
	}
	build, err := parseEngineRelease(name, data)
	if err != nil {
		return engineBuild{}, err
	}
	data, err = readReleaseData(ctx, build.ChecksumsURL)
	if err != nil {
		return engineBuild{}, err
	}
	build.SHA256, err = engineChecksum(data, name+".exe")
	return build, err
}
