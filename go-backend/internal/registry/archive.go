package registry

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// ArchiveImage 是 docker-archive 中的一个镜像。
type ArchiveImage struct {
	Config     json.RawMessage // 镜像配置（image config JSON）
	ConfigPath string
	RepoTags   []string
	Layers     []ArchiveLayer
}

// ArchiveLayer 是一层镜像内容（已解压）。
type ArchiveLayer struct {
	Path    string
	Content []byte
}

// ParseDockerArchive 解析 docker save 输出的归档（tar 或 tar.gz）。
// 与 Node 版 tar.parseDockerArchive 语义一致。
func ParseDockerArchive(buf []byte) ([]ArchiveImage, map[string][]byte, error) {
	var tarBuf []byte
	if isGzip(buf) {
		gz, err := gzip.NewReader(bytes.NewReader(buf))
		if err != nil {
			return nil, nil, fmt.Errorf("gzip 解压失败：%v", err)
		}
		tarBuf, err = io.ReadAll(gz)
		gz.Close()
		if err != nil {
			return nil, nil, fmt.Errorf("gzip 解压失败：%v", err)
		}
	} else {
		tarBuf = buf
	}
	files := map[string][]byte{}
	tr := tar.NewReader(bytes.NewReader(tarBuf))
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, nil, fmt.Errorf("tar 读取失败：%v", err)
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			continue
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		data, err := io.ReadAll(tr)
		if err != nil {
			return nil, nil, fmt.Errorf("tar 读取 %s 失败：%v", hdr.Name, err)
		}
		files[name] = data
	}

	manifestRaw, ok := files["manifest.json"]
	if !ok {
		return nil, nil, fmt.Errorf("不是有效的 docker-archive：缺少 manifest.json")
	}
	var manifest []struct {
		Config   string   `json:"Config"`
		RepoTags []string `json:"RepoTags"`
		Layers   []string `json:"Layers"`
	}
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		return nil, nil, fmt.Errorf("manifest.json 解析失败：%v", err)
	}
	if len(manifest) == 0 {
		return nil, nil, fmt.Errorf("manifest.json 为空")
	}

	images := make([]ArchiveImage, 0, len(manifest))
	for _, m := range manifest {
		cfg, ok := files[m.Config]
		if !ok {
			return nil, nil, fmt.Errorf("缺少镜像配置：%s", m.Config)
		}
		if !json.Valid(cfg) {
			return nil, nil, fmt.Errorf("镜像配置解析失败：%s", m.Config)
		}
		img := ArchiveImage{Config: cfg, ConfigPath: m.Config, RepoTags: m.RepoTags}
		for _, lp := range m.Layers {
			lc, ok := files[lp]
			if !ok {
				return nil, nil, fmt.Errorf("缺少层文件：%s", lp)
			}
			if isGzip(lc) {
				gz, err := gzip.NewReader(bytes.NewReader(lc))
				if err != nil {
					return nil, nil, fmt.Errorf("层 %s 解压失败：%v", lp, err)
				}
				un, err := io.ReadAll(gz)
				gz.Close()
				if err != nil {
					return nil, nil, fmt.Errorf("层 %s 解压失败：%v", lp, err)
				}
				lc = un
			}
			img.Layers = append(img.Layers, ArchiveLayer{Path: lp, Content: lc})
		}
		images = append(images, img)
	}
	return images, files, nil
}

// IsGzip 判断字节流是否为 gzip（魔数 1f 8b）。
func isGzip(b []byte) bool {
	return len(b) > 2 && b[0] == 0x1f && b[1] == 0x8b
}
