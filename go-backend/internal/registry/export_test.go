package registry

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"testing"
)

// TestExportResultWriteToStructure 校验流式写出的 tar 具备 docker save 的完整结构。
func TestExportResultWriteToStructure(t *testing.T) {
	layerA := []byte("layer-a-content")
	layerB := []byte("layer-b-content")

	workDir := t.TempDir()
	mkLayer := func(idx int, content []byte) *exportLayer {
		f, err := os.CreateTemp(workDir, "layer-*.tar")
		if err != nil {
			t.Fatalf("创建临时层失败：%v", err)
		}
		if _, err := f.Write(content); err != nil {
			t.Fatalf("写层失败：%v", err)
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			t.Fatalf("回绕层失败：%v", err)
		}
		return &exportLayer{file: f, size: int64(len(content)), digest: digestOf(content)}
	}

	res := &ExportResult{
		Filename:   "library_nginx-1.27.tar",
		Repo:       "library/nginx",
		Tag:        "1.27",
		Reference:  "library/nginx:1.27",
		LayerCount: 2,
		workDir:    workDir,
		layerFiles: []*exportLayer{mkLayer(0, layerA), mkLayer(1, layerB)},
	}
	defer res.Cleanup()

	cfg := map[string]any{
		"architecture": "amd64", "os": "linux", "config": map[string]any{},
		"rootfs": map[string]any{"type": "layers", "diff_ids": []string{digestOf(layerA), digestOf(layerB)}},
	}
	res.imageConfig = cfg

	var buf bytes.Buffer
	if err := res.WriteArchive(&buf); err != nil {
		t.Fatalf("写出归档失败：%v", err)
	}

	tr := tar.NewReader(bytes.NewReader(buf.Bytes()))
	files := map[string][]byte{}
	var names []string
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("读 tar 失败：%v", err)
		}
		names = append(names, hdr.Name)
		if hdr.Typeflag == tar.TypeReg {
			b, _ := io.ReadAll(tr)
			files[hdr.Name] = b
		}
	}

	// 1) manifest.json 必备且结构正确
	mfRaw, ok := files["manifest.json"]
	if !ok {
		t.Fatal("缺少 manifest.json")
	}
	var mf []struct {
		Config   string   `json:"Config"`
		RepoTags []string `json:"RepoTags"`
		Layers   []string `json:"Layers"`
	}
	if err := json.Unmarshal(mfRaw, &mf); err != nil {
		t.Fatalf("解析 manifest.json 失败：%v", err)
	}
	if len(mf) != 1 {
		t.Fatalf("manifest 应含 1 个镜像，实际 %d", len(mf))
	}
	if len(mf[0].RepoTags) != 1 || mf[0].RepoTags[0] != "library/nginx:1.27" {
		t.Fatalf("RepoTags 不正确：%v", mf[0].RepoTags)
	}
	if len(mf[0].Layers) != 2 {
		t.Fatalf("Layers 数量应为 2，实际 %d", len(mf[0].Layers))
	}

	// 2) 配置存在且与 manifest 引用一致
	if _, ok := files[mf[0].Config]; !ok {
		t.Fatalf("缺少配置 %s", mf[0].Config)
	}

	// 3) 每层内容与原始一致，目录名 = 内容摘要，且带 VERSION
	for i, want := range [][]byte{layerA, layerB} {
		lp := mf[0].Layers[i]
		got, ok := files[lp]
		if !ok {
			t.Fatalf("缺少层文件 %s", lp)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("层 %d 内容不一致：得到 %q，期望 %q", i, got, want)
		}
		id := lp[:len(lp)-len("/layer.tar")]
		if id != trimSHA(digestOf(want)) {
			t.Fatalf("层 %d 目录名应为内容摘要 %s，实际 %s", i, trimSHA(digestOf(want)), id)
		}
		if ver, ok := files[id+"/VERSION"]; !ok || string(ver) != "1.0" {
			t.Fatalf("层 %d 缺少有效 VERSION", i)
		}
	}

	// 4) repositories 兼容文件
	if _, ok := files["repositories"]; !ok {
		t.Fatal("缺少 repositories")
	}

	// 5) diff_ids 必须与实际层内容哈希一致
	var parsedCfg struct {
		RootFS struct {
			DiffIDs []string `json:"diff_ids"`
		} `json:"rootfs"`
	}
	if err := json.Unmarshal(files[mf[0].Config], &parsedCfg); err != nil {
		t.Fatalf("解析配置失败：%v", err)
	}
	if len(parsedCfg.RootFS.DiffIDs) != 2 {
		t.Fatalf("diff_ids 数量应为 2，实际 %d", len(parsedCfg.RootFS.DiffIDs))
	}
	for i, want := range [][]byte{layerA, layerB} {
		if parsedCfg.RootFS.DiffIDs[i] != digestOf(want) {
			t.Fatalf("diff_id %d 不匹配", i)
		}
	}
}

// trimSHA 去掉 sha256: 前缀。
func trimSHA(s string) string {
	const p = "sha256:"
	if len(s) > len(p) && s[:len(p)] == p {
		return s[len(p):]
	}
	return s
}

// TestPickPlatformManifest 校验多架构平台的选取逻辑。
func TestPickPlatformManifest(t *testing.T) {
	mk := func(os, arch, variant string, attestation bool) descriptor {
		d := descriptor{Platform: &platformSpec{OS: os, Architecture: arch, Variant: variant}}
		if attestation {
			d.Annotations = map[string]string{"vnd.docker.reference.type": "attestation-manifest"}
		}
		return d
	}
	items := []descriptor{
		mk("unknown", "unknown", "", true), // attestation，应被跳过
		mk("linux", "arm64", "v8", false),
		mk("linux", "amd64", "", false),
		mk("windows", "amd64", "", false),
	}

	// 不指定平台 → 优先 linux/amd64
	got, plat, err := pickPlatformManifest(items, "")
	if err != nil {
		t.Fatalf("默认选取失败：%v", err)
	}
	if got.Platform.Architecture != "amd64" || got.Platform.OS != "linux" {
		t.Fatalf("默认应选 linux/amd64，实际 %s", plat)
	}

	// 精确指定 arm64
	got, plat, err = pickPlatformManifest(items, "linux/arm64/v8")
	if err != nil {
		t.Fatalf("指定 arm64 失败：%v", err)
	}
	if got.Platform.Architecture != "arm64" {
		t.Fatalf("应选 arm64，实际 %s", plat)
	}

	// os/arch 匹配（不带 variant）
	got, plat, err = pickPlatformManifest(items, "linux/arm64")
	if err != nil {
		t.Fatalf("os/arch 匹配失败：%v", err)
	}
	if got.Platform.Architecture != "arm64" {
		t.Fatalf("应选 arm64，实际 %s", plat)
	}

	// 不存在的平台 → 报错
	if _, _, err := pickPlatformManifest(items, "linux/s390x"); err == nil {
		t.Fatal("不存在的平台应报错")
	}

	// 只有 attestation → 报错
	if _, _, err := pickPlatformManifest([]descriptor{mk("unknown", "unknown", "", true)}, ""); err == nil {
		t.Fatal("只有 attestation 时应报错")
	}
}

// TestGunzipBytesFallback 校验非 gzip 内容原样返回。
func TestGunzipBytesFallback(t *testing.T) {
	raw := []byte("not-gzip-content")
	if got := gunzipBytes(raw); !bytes.Equal(got, raw) {
		t.Fatalf("非 gzip 应原样返回，得到 %q", got)
	}
}

// TestIsGzipBytes 校验 gzip 魔数识别。
func TestIsGzipBytes(t *testing.T) {
	if isGzipBytes([]byte{0x1f, 0x8b, 0x08}) != true {
		t.Fatal("应识别为 gzip")
	}
	if isGzipBytes([]byte("plain")) {
		t.Fatal("普通文本不应识别为 gzip")
	}
	if isGzipBytes([]byte{0x1f}) {
		t.Fatal("过短内容不应识别为 gzip")
	}
}
