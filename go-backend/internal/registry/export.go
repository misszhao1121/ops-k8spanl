package registry

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
)

// ExportResult 是一次镜像导出的结果（docker-archive 内容）。
//
// 为了不在内存里堆叠整份镜像（32 位进程 166 MB 镜像即 OOM），
// 导出改为流式：层先落临时文件，再由 WriteTo 边生成 tar 边写响应。
// 使用方必须调用 Cleanup 释放临时文件。
type ExportResult struct {
	Filename   string
	Repo       string
	Tag        string
	Platform   string
	LayerCount int
	// 展示用的镜像标识（repo:tag）
	Reference string

	// 以下为流式导出所需的内部状态
	imageConfig map[string]any
	layerFiles  []*exportLayer
	workDir     string
}

// exportLayer 是落盘后的一个镜像层。
type exportLayer struct {
	file   *os.File
	size   int64
	digest string // 未压缩内容的 sha256（diff_id）
}

// Cleanup 删除导出过程中产生的临时文件。
func (r *ExportResult) Cleanup() {
	if r == nil {
		return
	}
	for _, l := range r.layerFiles {
		if l.file != nil {
			_ = l.file.Close()
		}
	}
	if r.workDir != "" {
		_ = os.RemoveAll(r.workDir)
	}
}

// manifestDoc 是 OCI / Docker v2 manifest 的通用结构。
type manifestDoc struct {
	SchemaVersion int               `json:"schemaVersion"`
	MediaType     string            `json:"mediaType"`
	Config        *descriptor       `json:"config"`
	Layers        []descriptor      `json:"layers"`
	Manifests     []descriptor      `json:"manifests"` // manifest list / OCI index
	Annotations   map[string]string `json:"annotations"`
}

// descriptor 是 manifest 里的 content descriptor。
type descriptor struct {
	MediaType   string            `json:"mediaType"`
	Digest      string            `json:"digest"`
	Size        int64             `json:"size"`
	Platform    *platformSpec     `json:"platform"`
	Annotations map[string]string `json:"annotations"`
}

// platformSpec 描述平台。
type platformSpec struct {
	Architecture string `json:"architecture"`
	OS           string `json:"os"`
	Variant      string `json:"variant"`
}

// PlatformString 返回 "os/arch[/variant]" 形式。
func (p *platformSpec) PlatformString() string {
	if p == nil {
		return ""
	}
	s := p.OS + "/" + p.Architecture
	if p.Variant != "" {
		s += "/" + p.Variant
	}
	return s
}

// digestOf 计算未压缩内容的 sha256 摘要（docker load 用它校验 diff_id）。
func digestOf(b []byte) string {
	h := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(h[:])
}

// gunzipBytes 解压 gzip；失败时返回原内容。
func gunzipBytes(b []byte) []byte {
	if !isGzip(b) {
		return b
	}
	gz, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return b
	}
	defer gz.Close()
	out, err := io.ReadAll(gz)
	if err != nil {
		return b
	}
	return out
}

// isGzipBytes 判断是否 gzip 流（魔数 0x1f 0x8b）。
func isGzipBytes(b []byte) bool {
	return len(b) >= 2 && b[0] == 0x1f && b[1] == 0x8b
}

// ExportImage 把仓库中的镜像导出为 docker-archive（tar），可被 docker load 直接导入。
// 对应 Node 版 registry-api.js 的 GET /pull 实现。
//
// platform 为空时：单架构镜像直接导出；多架构（manifest list / OCI index）
// 自动选第一个 linux 平台条目（调用方可传 "linux/arm64" 精确指定）。
//
// 实现要点：层以流方式下载到临时文件（同时记录未压缩内容摘要），
// 避免把整份镜像读进内存。调用方用 WriteTo 输出并 defer Cleanup。
func (c *Client) ExportImage(repo, tag, platform string) (*ExportResult, error) {
	repo = strings.TrimSpace(repo)
	tag = strings.TrimSpace(tag)
	if repo == "" || tag == "" {
		return nil, fmt.Errorf("缺少 repo 或 tag")
	}

	// 1) 取 manifest（可能是 manifest list，也可能直接是镜像 manifest）
	rawManifest, err := c.manifestBytes(repo, tag)
	if err != nil {
		return nil, fmt.Errorf("读取 manifest 失败：%v", err)
	}
	var doc manifestDoc
	if err := json.Unmarshal(rawManifest, &doc); err != nil {
		return nil, fmt.Errorf("解析 manifest 失败：%v", err)
	}

	selected := ""
	// 多架构：按平台选择子 manifest
	if len(doc.Manifests) > 0 && doc.Config == nil {
		chosen, plat, err := pickPlatformManifest(doc.Manifests, platform)
		if err != nil {
			return nil, err
		}
		rawManifest, err = c.manifestBytes(repo, chosen.Digest)
		if err != nil {
			return nil, fmt.Errorf("读取子 manifest 失败：%v", err)
		}
		doc = manifestDoc{}
		if err := json.Unmarshal(rawManifest, &doc); err != nil {
			return nil, fmt.Errorf("解析子 manifest 失败：%v", err)
		}
		selected = plat
	}

	if doc.Config == nil {
		return nil, fmt.Errorf("manifest 中没有 config 信息")
	}
	if len(doc.Layers) == 0 {
		return nil, fmt.Errorf("manifest 中没有层信息")
	}

	res := &ExportResult{
		Filename:   strings.NewReplacer("/", "_", "\\", "_").Replace(repo) + "-" + tag + ".tar",
		Repo:       repo,
		Tag:        tag,
		Platform:   selected,
		LayerCount: len(doc.Layers),
		Reference:  repo + ":" + tag,
	}

	workDir, err := os.MkdirTemp("", "gx-image-export-")
	if err != nil {
		return nil, fmt.Errorf("创建临时目录失败：%v", err)
	}
	res.workDir = workDir
	// 失败路径统一清理
	ok := false
	defer func() {
		if !ok {
			res.Cleanup()
		}
	}()

	// 2) 逐层流式下载并解压落盘（docker-archive 的 layer.tar 必须是未压缩 tar）
	res.layerFiles = make([]*exportLayer, 0, len(doc.Layers))
	for i, l := range doc.Layers {
		el, derr := c.downloadLayerToFile(repo, l.Digest, workDir, i)
		if derr != nil {
			return nil, fmt.Errorf("下载层 %s 失败：%v", l.Digest, derr)
		}
		res.layerFiles = append(res.layerFiles, el)
	}

	// 3) 取镜像配置（很小，可整体读）
	var imageConfig map[string]any
	cfgBlob, err := c.blobBytes(repo, doc.Config.Digest)
	if err == nil {
		if json.Unmarshal(cfgBlob, &imageConfig) != nil {
			imageConfig = nil
		}
	}
	if imageConfig == nil {
		imageConfig = map[string]any{"architecture": "amd64", "os": "linux", "config": map[string]any{}, "history": []any{}}
	}

	// 4) rootfs.diff_ids 必须用「未压缩内容」的哈希（仓库 config 给的是压缩层哈希）
	diffIDs := make([]string, len(res.layerFiles))
	for i, l := range res.layerFiles {
		diffIDs[i] = l.digest
	}
	imageConfig["rootfs"] = map[string]any{"type": "layers", "diff_ids": diffIDs}

	// 5) 按所选平台修正架构标识
	if selected != "" {
		parts := strings.Split(selected, "/")
		if len(parts) >= 2 {
			imageConfig["os"] = parts[0]
			imageConfig["architecture"] = parts[1]
			if len(parts) >= 3 {
				imageConfig["variant"] = parts[2]
			}
		}
	}
	res.imageConfig = imageConfig

	ok = true
	return res, nil
}

// downloadLayerToFile 以流方式下载一层，解压后写入临时文件，返回文件与摘要。
// 全程不把层内容整体驻留内存：解压在流上完成，摘要边写边算。
func (c *Client) downloadLayerToFile(repo, digest, workDir string, idx int) (*exportLayer, error) {
	rc, err := c.openBlobStream(repo, digest)
	if err != nil {
		return nil, err
	}
	defer rc.Close()

	// 先读魔数判断是否 gzip，再据此选择读取源
	peek := make([]byte, 2)
	n, _ := io.ReadFull(rc, peek)
	head := peek[:n]
	var src io.Reader = io.MultiReader(bytes.NewReader(head), rc)
	if isGzipBytes(head) {
		gz, gerr := gzip.NewReader(src)
		if gerr != nil {
			return nil, fmt.Errorf("解压层失败：%v", gerr)
		}
		defer gz.Close()
		src = gz
	}

	f, err := os.CreateTemp(workDir, fmt.Sprintf("layer-%03d-*.tar", idx))
	if err != nil {
		return nil, err
	}
	el := &exportLayer{file: f}
	hasher := sha256.New()
	// 边写文件边算未压缩内容摘要
	nw, werr := io.Copy(io.MultiWriter(f, hasher), src)
	if werr != nil {
		_ = f.Close()
		return nil, fmt.Errorf("写入层内容失败：%v", werr)
	}
	el.size = nw
	el.digest = "sha256:" + hex.EncodeToString(hasher.Sum(nil))
	if _, serr := f.Seek(0, io.SeekStart); serr != nil {
		_ = f.Close()
		return nil, serr
	}
	return el, nil
}

// WriteTo 把 docker-archive 流式写入 w（边生成 tar 边输出，不在内存缓冲整份归档）。
// 结构：manifest.json + <config>.json + <layerId>/VERSION + <layerId>/layer.tar + repositories
func (r *ExportResult) WriteArchive(w io.Writer) error {
	if r == nil {
		return fmt.Errorf("导出结果为空")
	}
	tw := tar.NewWriter(w)

	cfgJSON, err := json.Marshal(r.imageConfig)
	if err != nil {
		return fmt.Errorf("序列化镜像配置失败：%v", err)
	}
	cfgName := strings.TrimPrefix(digestOf(cfgJSON), "sha256:") + ".json"

	// 每层的目录名用其未压缩内容摘要
	layerIDs := make([]string, len(r.layerFiles))
	for i, l := range r.layerFiles {
		layerIDs[i] = strings.TrimPrefix(l.digest, "sha256:")
	}

	// 1) manifest.json —— docker load 的入口
	type mfLayer struct {
		Config   string   `json:"Config"`
		RepoTags []string `json:"RepoTags"`
		Layers   []string `json:"Layers"`
	}
	mf := []mfLayer{{
		Config:   cfgName,
		RepoTags: []string{r.Reference},
		Layers:   make([]string, len(layerIDs)),
	}}
	for i, id := range layerIDs {
		mf[0].Layers[i] = id + "/layer.tar"
	}
	mfJSON, err := json.Marshal(mf)
	if err != nil {
		return fmt.Errorf("序列化 manifest.json 失败：%v", err)
	}
	if err := writeTarFile(tw, "manifest.json", mfJSON); err != nil {
		return err
	}

	// 2) 镜像配置
	if err := writeTarFile(tw, cfgName, cfgJSON); err != nil {
		return err
	}

	// 3) 各层内容 + VERSION
	for i, l := range r.layerFiles {
		dir := layerIDs[i] + "/"
		if err := writeTarFile(tw, dir+"VERSION", []byte("1.0")); err != nil {
			return err
		}
		if err := writeTarFileFromReader(tw, dir+"layer.tar", l.file, l.size); err != nil {
			return err
		}
	}

	// 4) repositories —— 兼容老版 docker load
	reposJSON, _ := json.Marshal(map[string]any{
		"": map[string]any{r.Reference: map[string]any{"": layerIDs[len(layerIDs)-1]}},
	})
	if err := writeTarFile(tw, "repositories", reposJSON); err != nil {
		return err
	}

	if err := tw.Close(); err != nil {
		return fmt.Errorf("收尾 tar 失败：%v", err)
	}
	return nil
}

// writeTarFile 往 tar 写入一个普通文件（内容已在内存中）。
func writeTarFile(tw *tar.Writer, name string, content []byte) error {
	hdr := &tar.Header{
		Name:     name,
		Mode:     0644,
		Size:     int64(len(content)),
		Typeflag: tar.TypeReg,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return fmt.Errorf("写入 tar 头 %s 失败：%v", name, err)
	}
	if _, err := tw.Write(content); err != nil {
		return fmt.Errorf("写入 tar 内容 %s 失败：%v", name, err)
	}
	return nil
}

// writeTarFileFromReader 从文件流写入一个 tar 条目（用于大层，不驻留内存）。
func writeTarFileFromReader(tw *tar.Writer, name string, r io.Reader, size int64) error {
	hdr := &tar.Header{
		Name:     name,
		Mode:     0644,
		Size:     size,
		Typeflag: tar.TypeReg,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return fmt.Errorf("写入 tar 头 %s 失败：%v", name, err)
	}
	if _, err := io.Copy(tw, r); err != nil {
		return fmt.Errorf("写入 tar 内容 %s 失败：%v", name, err)
	}
	return nil
}

// pickPlatformManifest 从 manifest list 中选一个平台条目。
func pickPlatformManifest(items []descriptor, want string) (*descriptor, string, error) {
	want = strings.TrimSpace(want)
	var firstLinux *descriptor
	for i := range items {
		it := &items[i]
		// 跳过 attestation / 非镜像条目
		if it.Annotations != nil {
			if v, ok := it.Annotations["vnd.docker.reference.type"]; ok && v == "attestation-manifest" {
				continue
			}
		}
		plat := it.Platform.PlatformString()
		if want != "" {
			// 精确匹配，或 os/arch 匹配（用户传 linux/amd64，条目是 linux/amd64/v3）
			if plat == want || (it.Platform != nil && it.Platform.OS+"/"+it.Platform.Architecture == want) {
				return it, plat, nil
			}
			continue
		}
		if it.Platform != nil && it.Platform.OS == "linux" {
			if firstLinux == nil {
				firstLinux = it
			}
			// 优先 amd64（与 Node 版默认行为接近）
			if it.Platform.Architecture == "amd64" {
				return it, plat, nil
			}
		}
	}
	if want != "" {
		return nil, "", fmt.Errorf("镜像不含平台 %s", want)
	}
	if firstLinux != nil {
		return firstLinux, firstLinux.Platform.PlatformString(), nil
	}
	return nil, "", fmt.Errorf("镜像不含 linux 平台条目")
}

// manifestBytes 取 manifest 原始字节。
func (c *Client) manifestBytes(repo, reference string) ([]byte, error) {
	path := "/v2/" + EncodeRepo(repo) + "/manifests/" + reference
	res, err := c.request("GET", path, map[string]any{
		"headers": map[string]string{"Accept": ManifestAccept},
		"raw":     true,
	})
	if err != nil {
		return nil, err
	}
	return res.Buffer, nil
}

// blobBytes 取 blob 原始字节（用于体积很小的 config blob）。
func (c *Client) blobBytes(repo, digest string) ([]byte, error) {
	path := "/v2/" + EncodeRepo(repo) + "/blobs/" + digest
	res, err := c.request("GET", path, map[string]any{"raw": true})
	if err != nil {
		return nil, err
	}
	return res.Buffer, nil
}
