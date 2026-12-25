package registry

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"testing"
)

// buildTestArchive 构造一个最小 docker-archive（tar 或 tar.gz）。
func buildTestArchive(t *testing.T, gz bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	add := func(name string, content []byte) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(content))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	add("manifest.json", []byte(`[{"Config":"abc123.json","RepoTags":["test/img:v1"],"Layers":["aaa/layer.tar"]}]`))
	add("abc123.json", []byte(`{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:aaa"]}}`))
	add("aaa/layer.tar", []byte("hello-layer-content"))
	tw.Close()
	raw := buf.Bytes()
	if !gz {
		return raw
	}
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	_, _ = zw.Write(raw)
	zw.Close()
	return gzBuf.Bytes()
}

func TestParseDockerArchive(t *testing.T) {
	for _, gz := range []bool{false, true} {
		images, files, err := ParseDockerArchive(buildTestArchive(t, gz))
		if err != nil {
			t.Fatalf("gz=%v: %v", gz, err)
		}
		if len(images) != 1 {
			t.Fatalf("gz=%v: images=%d", gz, len(images))
		}
		img := images[0]
		if img.ConfigPath != "abc123.json" {
			t.Fatalf("config path=%s", img.ConfigPath)
		}
		if len(img.RepoTags) != 1 || img.RepoTags[0] != "test/img:v1" {
			t.Fatalf("repotags=%v", img.RepoTags)
		}
		if len(img.Layers) != 1 {
			t.Fatalf("layers=%d", len(img.Layers))
		}
		if string(img.Layers[0].Content) != "hello-layer-content" {
			t.Fatalf("layer content=%q", img.Layers[0].Content)
		}
		if !json.Valid(img.Config) {
			t.Fatalf("config invalid")
		}
		if len(files) < 3 {
			t.Fatalf("files=%d", len(files))
		}
	}
}

func TestParseDockerArchive_Errors(t *testing.T) {
	// 空内容
	if _, _, err := ParseDockerArchive(nil); err == nil {
		t.Fatal("nil archive should error")
	}
	// 非 tar
	if _, _, err := ParseDockerArchive([]byte("not a tar")); err == nil {
		t.Fatal("garbage should error")
	}
	// tar 无 manifest.json
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	_ = tw.WriteHeader(&tar.Header{Name: "foo.txt", Size: 3})
	_, _ = tw.Write([]byte("bar"))
	tw.Close()
	if _, _, err := ParseDockerArchive(buf.Bytes()); err == nil || !bytes.Contains([]byte(err.Error()), []byte("manifest.json")) {
		t.Fatalf("expected manifest.json error, got %v", err)
	}
}

func TestIsGzip(t *testing.T) {
	if !isGzip([]byte{0x1f, 0x8b, 0x08, 0x00}) {
		t.Fatal("gzip magic not detected")
	}
	if isGzip([]byte{0x00, 0x01}) {
		t.Fatal("non-gzip falsely detected")
	}
}
