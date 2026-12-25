// Package helm 实现 Helm Chart 仓库与应用管理。
//
// 与 Node 版 helm.js / helm-api.js 行为一致：
//   - 拉取 index.yaml 并解析 Chart 列表
//   - 下载 .tgz 解包，得到 templates 与 values
//   - 安装/卸载通过 K8S API（需 K8S 模块就绪后接入）
package helm

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// Repo 是一个 Chart 仓库。
type Repo struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	URL        string `json:"url"`
	Username   string `json:"username"`
	Password   string `json:"password"`
	ChartCount int    `json:"chartCount"`
	LastSyncAt string `json:"lastSyncAt"`
	LastError  string `json:"lastError"`
}

// App 是已安装的 Helm 应用。
type App struct {
	ID           string         `json:"id"`
	Name         string         `json:"name"`
	ReleaseName  string         `json:"releaseName"`
	ChartName    string         `json:"chartName"`
	ChartVersion string         `json:"chartVersion"`
	Namespace    string         `json:"namespace"`
	Chart        string         `json:"chart"`
	Version      string         `json:"version"`
	RepoID       string         `json:"repoId"`
	RepoName     string         `json:"repoName"`
	ClusterID    string         `json:"clusterId"`
	Values       map[string]any `json:"values"`
	Manifests    []AppManifest  `json:"manifests"`
	Status       string         `json:"status"`
	InstalledAt  string         `json:"installedAt"`
	CreatedAt    string         `json:"createdAt"`
	UpdatedAt    string         `json:"updatedAt"`
}

// AppManifest 是应用的一条已渲染清单。
type AppManifest struct {
	File string `json:"file"`
	YAML string `json:"yaml"`
}

// Chart 是一个 Chart 版本条目。
type Chart struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Version     string   `json:"version"`
	AppVersion  string   `json:"appVersion"`
	CreatedAt   string   `json:"createdAt"`
	Home        string   `json:"home"`
	Keywords    []string `json:"keywords"`
	Maintainers []string `json:"maintainers"`
	Deprecated  bool     `json:"deprecated"`
	URLs        []string `json:"urls"`
	Digest      string   `json:"digest"`
	RepoID      string   `json:"repoId,omitempty"`
	RepoName    string   `json:"repoName,omitempty"`
}

// Index 是仓库索引。
type Index struct {
	Charts   []Chart `json:"charts"`
	Count    int     `json:"count"`
	IndexURL string  `json:"indexUrl"`
}

// FetchIndex 拉取并解析仓库 index.yaml。
func FetchIndex(repo Repo) (*Index, error) {
	base := strings.TrimRight(repo.URL, "/")
	indexURL := base + "/index.yaml"
	headers := map[string]string{
		"User-Agent": "GuanXing-Helm/1.0",
		"Accept":     "application/yaml,text/yaml,text/plain,*/*",
	}
	if repo.Username != "" {
		token := base64.StdEncoding.EncodeToString([]byte(repo.Username + ":" + repo.Password))
		headers["Authorization"] = "Basic " + token
	}
	client := &http.Client{Timeout: 30 * time.Second}
	req, err := http.NewRequest(http.MethodGet, indexURL, nil)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	charts, err := parseIndex(string(body))
	if err != nil {
		return nil, err
	}
	return &Index{Charts: charts, Count: len(charts), IndexURL: indexURL}, nil
}

// parseIndex 解析 index.yaml 的 entries 结构。
func parseIndex(text string) ([]Chart, error) {
	var doc map[string]any
	if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
		return nil, fmt.Errorf("解析 index.yaml 失败：%w", err)
	}
	raw, ok := doc["entries"]
	if !ok {
		return []Chart{}, nil
	}
	var entries []map[string]any
	switch t := raw.(type) {
	case []any:
		for _, e := range t {
			if m, ok := e.(map[string]any); ok {
				entries = append(entries, m)
			}
		}
	case map[string]any:
		for _, v := range t {
			if arr, ok := v.([]any); ok {
				for _, e := range arr {
					if m, ok := e.(map[string]any); ok {
						entries = append(entries, m)
					}
				}
			}
		}
	}
	charts := []Chart{}
	for _, e := range entries {
		name := str(e["name"])
		if name == "" {
			continue
		}
		charts = append(charts, Chart{
			Name:        name,
			Description: str(e["description"]),
			Version:     str(e["version"]),
			AppVersion:  firstStr(e, "appVersion", "appversion"),
			CreatedAt:   str(e["created"]),
			Home:        str(e["home"]),
			Keywords:    strSlice(e["keywords"]),
			Maintainers: maintainers(e["maintainers"]),
			Deprecated:  e["deprecated"] == true,
			URLs:        strSlice(e["urls"]),
			Digest:      str(e["digest"]),
		})
	}
	return charts, nil
}

// ChartFiles 是 Chart 包内的文件。
type ChartFiles struct {
	Templates map[string]string `json:"templates"`
	Values    map[string]any    `json:"values"`
	ChartMeta map[string]any    `json:"chart"`
}

// FetchChartFiles 下载并解包 Chart。
func FetchChartFiles(repo Repo, chartName, version, chartURL string) (*ChartFiles, error) {
	base := strings.TrimRight(repo.URL, "/")
	url := chartURL
	if url == "" || !strings.HasPrefix(url, "http") {
		url = fmt.Sprintf("%s/%s-%s.tgz", base, chartName, version)
	}
	headers := map[string]string{"User-Agent": "GuanXing-Helm/1.0"}
	if repo.Username != "" {
		token := base64.StdEncoding.EncodeToString([]byte(repo.Username + ":" + repo.Password))
		headers["Authorization"] = "Basic " + token
	}
	client := &http.Client{Timeout: 30 * time.Second}
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("下载 Chart 失败：HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("解压 Chart 失败：%w", err)
	}
	defer gz.Close()
	tarBuf, err := io.ReadAll(gz)
	if err != nil {
		return nil, err
	}
	return readChartFiles(tarBuf)
}

// readChartFiles 解析 tar 中的 templates 与 values。
func readChartFiles(tarBuf []byte) (*ChartFiles, error) {
	out := &ChartFiles{
		Templates: map[string]string{},
		Values:    map[string]any{},
		ChartMeta: map[string]any{},
	}
	tr := tar.NewReader(bytes.NewReader(tarBuf))
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if hdr.Typeflag != '0' && hdr.Typeflag != 0 {
			continue
		}
		name := hdr.Name
		// 去掉顶层目录（chart-name/）
		if i := strings.Index(name, "/"); i >= 0 {
			name = name[i+1:]
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			return nil, err
		}
		switch {
		case strings.HasPrefix(name, "templates/") && strings.HasSuffix(name, ".yaml"):
			out.Templates[name] = string(data)
		case name == "values.yaml":
			var v map[string]any
			if err := yaml.Unmarshal(data, &v); err == nil {
				out.Values = v
			}
		case name == "Chart.yaml":
			var v map[string]any
			if err := yaml.Unmarshal(data, &v); err == nil {
				out.ChartMeta = v
			}
		}
	}
	return out, nil
}

// SortCharts 按版本倒序、名称升序排列。
func SortCharts(charts []Chart) {
	sort.SliceStable(charts, func(i, j int) bool {
		vi := versionKey(charts[i].Version)
		vj := versionKey(charts[j].Version)
		if vi != vj {
			return vi > vj
		}
		return charts[i].Name < charts[j].Name
	})
}

// versionKey 把版本号转成可比较的字符串（数字段补零）。
var numPart = regexp.MustCompile(`\d+`)

func versionKey(v string) string {
	parts := numPart.FindAllString(v, -1)
	if len(parts) == 0 {
		return v
	}
	out := v
	for _, p := range parts {
		out = strings.Replace(out, p, fmt.Sprintf("%08s", p), 1)
	}
	return out
}

func str(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func firstStr(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s := str(v); s != "" {
				return s
			}
		}
	}
	return ""
}

func strSlice(v any) []string {
	out := []string{}
	switch t := v.(type) {
	case []any:
		for _, x := range t {
			out = append(out, str(x))
		}
	case []string:
		out = append(out, t...)
	case string:
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func maintainers(v any) []string {
	out := []string{}
	if arr, ok := v.([]any); ok {
		for _, x := range arr {
			if m, ok := x.(map[string]any); ok {
				if n := str(m["name"]); n != "" {
					out = append(out, n)
				}
			}
		}
	}
	return out
}

// JSONString 把任意值转成 JSON 文本（用于接口输出）。
func JSONString(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return string(b)
}
