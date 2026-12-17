// Package k8s 实现 Kubernetes 集群接入与操作（基于官方 client-go）。
//
// 与 Node 版 k8s-api.js / k8s-client.js 保持同一套 API 契约，
// 但底层改用官方 client-go —— kubeconfig 解析、TLS、watch、exec
// 全部走官方实现，避免手写客户端的兼容性问题。
package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

// Cluster 是一个集群接入配置。
type Cluster struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Server      string `json:"server"`
	Kubeconfig  string `json:"kubeconfig"`
	Context     string `json:"context"`
	Namespace   string `json:"namespace"`
	BaseDir     string `json:"baseDir,omitempty"`
	Remark      string `json:"remark,omitempty"`
	Enabled     bool   `json:"enabled,omitempty"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
	// 连通性探测结果（由 test / 接入时 probe 写回，前端「连接状态」列依赖这三项）
	LastCheck   any    `json:"lastCheck"`
	LastError   string `json:"lastError"`
	LastVersion string `json:"lastVersion"`
}

// View 是集群的脱敏视图（不返回 kubeconfig 明文）。
// 字段与 Node 版 k8s-api.js 的 viewOf() 完全一致。
type View struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Remark      string   `json:"remark"`
	Context     string   `json:"context"`
	Namespace   string   `json:"namespace"`
	CreatedAt   string   `json:"createdAt"`
	UpdatedAt   string   `json:"updatedAt"`
	LastCheck   any      `json:"lastCheck"`
	LastError   string   `json:"lastError"`
	LastVersion string   `json:"lastVersion"`
	Server      string   `json:"server"`
	Contexts    []any    `json:"contexts"`
	Auth        string   `json:"auth"`
	Insecure    bool     `json:"insecure"`
	Protocol    string   `json:"protocol"`
	PlainHTTP   bool     `json:"plainHttp"`
}

// View 返回脱敏视图（含 kubeconfig 摘要信息）。
func (c Cluster) View() View {
	v := View{
		ID: c.ID, Name: c.Name, Remark: c.Remark, Context: c.Context,
		Namespace: c.Namespace, CreatedAt: c.CreatedAt, UpdatedAt: c.UpdatedAt,
		LastCheck: c.LastCheck, LastError: c.LastError, LastVersion: c.LastVersion,
		Server: c.Server, Contexts: []any{}, Auth: "", Insecure: false,
	}
	if v.Namespace == "" {
		v.Namespace = "default"
	}
	if info, err := parseKubeconfig(c.Kubeconfig, c.BaseDir); err == nil {
		v.Auth = info.Auth
		v.Insecure = info.Insecure
		if info.Server != "" {
			v.Server = info.Server
		}
		v.Contexts = info.Contexts
		v.Protocol = info.Protocol
		v.PlainHTTP = info.Protocol == "http:"
		if v.Context == "" {
			v.Context = info.CurrentContext
		}
	}
	return v
}

// KubeconfigInfo 是 kubeconfig 的解析结果。
type KubeconfigInfo struct {
	Server        string
	CurrentContext string
	Contexts      []any
	Auth          string
	Insecure      bool
	Protocol      string
}

// KubeconfigInfo 返回集群 kubeconfig 的摘要信息。
func (m *Client) KubeconfigInfo(c Cluster) (*KubeconfigInfo, error) {
	return parseKubeconfig(c.Kubeconfig, c.BaseDir)
}

// parseKubeconfig 解析 kubeconfig（YAML）。
func parseKubeconfig(raw, baseDir string) (*KubeconfigInfo, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, fmt.Errorf("kubeconfig 为空")
	}
	var doc struct {
		CurrentContext string `yaml:"current-context"`
		Clusters       []struct {
			Name    string `yaml:"name"`
			Cluster struct {
				Server                string `yaml:"server"`
				CertificateAuthority string `yaml:"certificate-authority"`
				InsecureSkipTLSVerify bool   `yaml:"insecure-skip-tls-verify"`
			} `yaml:"cluster"`
		} `yaml:"clusters"`
		Contexts []struct {
			Name    string `yaml:"name"`
			Context struct {
				Cluster string `yaml:"cluster"`
				User    string `yaml:"user"`
			} `yaml:"context"`
		} `yaml:"contexts"`
		Users []struct {
			Name string `yaml:"name"`
			User struct {
				Token                 string `yaml:"token"`
				Username              string `yaml:"username"`
				Password              string `yaml:"password"`
				ClientCertificate     string `yaml:"client-certificate"`
				ClientCertificateData string `yaml:"client-certificate-data"`
			} `yaml:"user"`
		} `yaml:"users"`
	}
	if err := yaml.Unmarshal([]byte(raw), &doc); err != nil {
		return nil, fmt.Errorf("解析 kubeconfig 失败：%w", err)
	}
	out := &KubeconfigInfo{
		CurrentContext: doc.CurrentContext,
		Contexts:       []any{},
		Auth:           "token",
	}
	for _, c := range doc.Clusters {
		if out.Server == "" {
			out.Server = c.Cluster.Server
			out.Insecure = c.Cluster.InsecureSkipTLSVerify
		}
	}
	out.Protocol = ""
	if out.Server != "" {
		if i := strings.Index(out.Server, "://"); i > 0 {
			out.Protocol = out.Server[:i+3]
		}
	}
	// 认证方式：token / 用户名密码 / 客户端证书
	for _, u := range doc.Users {
		if u.User.Token != "" {
			out.Auth = "token"
			break
		}
		if u.User.Username != "" {
			out.Auth = "password"
			break
		}
		if u.User.ClientCertificate != "" || u.User.ClientCertificateData != "" {
			out.Auth = "certificate"
			break
		}
	}
	for _, c := range doc.Contexts {
		out.Contexts = append(out.Contexts, map[string]any{
			"name": c.Name, "cluster": c.Context.Cluster, "user": c.Context.User,
		})
	}
	return out, nil
}

// Store 管理集群凭据（持久化到 k8s-clusters.json）。
type Store struct {
	mu   sync.RWMutex
	file string
}

// NewStore 创建并加载集群存储。
func NewStore(dataDir string) *Store {
	return &Store{file: filepath.Join(dataDir, "k8s-clusters.json")}
}

type clustersFile struct {
	Version  int       `json:"version"`
	UpdatedAt string   `json:"updatedAt"`
	Clusters []Cluster `json:"clusters"`
}

// List 返回全部集群。
func (s *Store) List() []Cluster {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.read()
}

func (s *Store) read() []Cluster {
	raw, err := os.ReadFile(s.file)
	if err != nil {
		return []Cluster{}
	}
	var doc clustersFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		return []Cluster{}
	}
	if doc.Clusters == nil {
		return []Cluster{}
	}
	return doc.Clusters
}

func (s *Store) write(clusters []Cluster) {
	doc := clustersFile{
		Version: 1,
		UpdatedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		Clusters: clusters,
	}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.file), 0o755)
	_ = os.WriteFile(s.file, b, 0o600)
}

// Find 按 ID 查找集群。
func (s *Store) Find(id string) *Cluster {
	for _, c := range s.List() {
		if c.ID == id {
			cc := c
			return &cc
		}
	}
	return nil
}

// EnsureServer 若集群缺少 server 字段，从 kubeconfig 解析并回写。
func (s *Store) EnsureServer(c *Cluster) {
	if c == nil || c.Server != "" || c.Kubeconfig == "" {
		return
	}
	if server := parseServerFromKubeconfig(c.Kubeconfig); server != "" {
		c.Server = server
		s.Save(*c)
	}
}

// Save 新增或更新集群。
func (s *Store) Save(c Cluster) Cluster {
	s.mu.Lock()
	defer s.mu.Unlock()
	clusters := s.read()
	for i := range clusters {
		if clusters[i].ID == c.ID {
			clusters[i] = c
			s.write(clusters)
			return c
		}
	}
	clusters = append(clusters, c)
	s.write(clusters)
	return c
}

// Remove 删除集群。
func (s *Store) Remove(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	clusters := s.read()
	out := make([]Cluster, 0, len(clusters))
	found := false
	for _, c := range clusters {
		if c.ID == id {
			found = true
			continue
		}
		out = append(out, c)
	}
	if found {
		s.write(out)
	}
	return found
}

// Client 缓存集群的 clientset。
type Client struct {
	store    *Store
	mu       sync.Mutex
	clients  map[string]*cachedClient
	allowHTTP bool
}

type cachedClient struct {
	cs    *kubernetes.Clientset
	rest  *rest.Config
	built time.Time
}

// NewClient 创建客户端管理器。
func NewClient(store *Store, allowPlainHTTP bool) *Client {
	return &Client{
		store:     store,
		clients:   map[string]*cachedClient{},
		allowHTTP: allowPlainHTTP,
	}
}

// restConfigFor 构造（或复用）集群的 REST 配置。
func (m *Client) restConfigFor(cluster Cluster, contextOverride string) (*rest.Config, error) {
	key := cluster.ID + "|" + contextOverride
	m.mu.Lock()
	defer m.mu.Unlock()
	if c, ok := m.clients[key]; ok && time.Since(c.built) < 5*time.Minute {
		return c.rest, nil
	}
	raw := []byte(cluster.Kubeconfig)
	if cluster.BaseDir != "" {
		raw = expandCertRefs(raw, cluster.BaseDir)
	}
	cc, err := clientcmd.RESTConfigFromKubeConfig(raw)
	if err != nil {
		return nil, fmt.Errorf("解析 kubeconfig 失败：%w", err)
	}
	if contextOverride != "" {
		if raw2, err := withCurrentContext(raw, contextOverride); err == nil {
			raw = raw2
		}
	}
	if strings.HasPrefix(cc.Host, "http://") && !m.allowHTTP {
		return nil, fmt.Errorf("该集群地址使用 http:// 明文，Token 与证书会明文传输。请改用 https 的 kubeconfig；确认为可信内网后，在服务端 .env 设置 K8S_ALLOW_HTTP_CLUSTERS=1 并重启服务。")
	}
	cs, err := kubernetes.NewForConfig(cc)
	if err != nil {
		return nil, fmt.Errorf("创建客户端失败：%w", err)
	}
	m.clients[key] = &cachedClient{cs: cs, rest: cc, built: time.Now()}
	return cc, nil
}

// ClientSet 构造（或复用）集群的 clientset。
func (m *Client) ClientSet(cluster Cluster, contextOverride string) (*kubernetes.Clientset, error) {
	key := cluster.ID + "|" + contextOverride
	m.mu.Lock()
	if c, ok := m.clients[key]; ok && time.Since(c.built) < 5*time.Minute && c.cs != nil {
		cs := c.cs
		m.mu.Unlock()
		return cs, nil
	}
	m.mu.Unlock()

	cc, err := m.restConfigFor(cluster, contextOverride)
	if err != nil {
		return nil, err
	}
	cs, err := kubernetes.NewForConfig(cc)
	if err != nil {
		return nil, fmt.Errorf("创建客户端失败：%w", err)
	}
	m.mu.Lock()
	if c, ok := m.clients[key]; ok {
		c.cs = cs
		c.built = time.Now()
	} else {
		m.clients[key] = &cachedClient{cs: cs, rest: cc, built: time.Now()}
	}
	m.mu.Unlock()
	return cs, nil
}

// expandCertRefs 把 kubeconfig 中相对路径的证书引用展开为绝对路径。
func expandCertRefs(raw []byte, baseDir string) []byte {
	lines := strings.Split(string(raw), "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		for _, key := range []string{"certificate-authority", "client-certificate", "client-key"} {
			if !strings.HasPrefix(trimmed, key+":") {
				continue
			}
			val := strings.TrimSpace(strings.TrimPrefix(trimmed, key+":"))
			if val == "" || strings.Contains(val, "://") || filepath.IsAbs(val) {
				continue
			}
			abs := filepath.Join(baseDir, val)
			lines[i] = strings.Replace(line, val, abs, 1)
		}
	}
	return []byte(strings.Join(lines, "\n"))
}

// parseServerFromKubeconfig 从 kubeconfig 文本解析 server 地址。
func parseServerFromKubeconfig(kubeconfig string) string {
	var doc struct {
		Clusters []struct {
			Cluster struct {
				Server string `yaml:"server"`
			} `yaml:"cluster"`
		} `yaml:"clusters"`
	}
	if err := yaml.Unmarshal([]byte(kubeconfig), &doc); err != nil {
		return ""
	}
	for _, c := range doc.Clusters {
		if c.Cluster.Server != "" {
			return c.Cluster.Server
		}
	}
	return ""
}

// withCurrentContext 改写 kubeconfig 的 current-context。
func withCurrentContext(raw []byte, ctxName string) ([]byte, error) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	doc["current-context"] = ctxName
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Test 测试集群连通性。
func (m *Client) Test(cluster Cluster) map[string]any {
	out := map[string]any{
		"id": cluster.ID, "name": cluster.Name, "healthy": false,
		"version": "", "nodeCount": 0, "namespaceCount": 0, "lastError": "",
	}
	cs, err := m.ClientSet(cluster, cluster.Context)
	if err != nil {
		out["lastError"] = err.Error()
		return out
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	nodes, err := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 200})
	if err != nil {
		out["lastError"] = err.Error()
		return out
	}
	ns, err := cs.CoreV1().Namespaces().List(ctx, metav1.ListOptions{Limit: 200})
	if err != nil {
		out["lastError"] = err.Error()
		return out
	}
	ver := ""
	if nodes != nil && nodes.ListMeta.ResourceVersion != "" {
		ver = nodes.ListMeta.ResourceVersion
	}
	if sv, err := cs.Discovery().ServerVersion(); err == nil {
		ver = sv.GitVersion
	}
	out["healthy"] = true
	out["version"] = ver
	out["nodeCount"] = len(nodes.Items)
	out["namespaceCount"] = len(ns.Items)
	return out
}

// Probe 测试集群连通性并把结果写回集群记录（对齐 Node 版 probe()：
// 更新 lastCheck / lastError / lastVersion 并持久化，供前端「连接状态」列展示）。
func (m *Client) Probe(store *Store, cluster Cluster) map[string]any {
	out := m.Test(cluster)
	cluster.LastCheck = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if out["healthy"] == true {
		cluster.LastVersion = fmt.Sprint(out["version"])
		cluster.LastError = ""
	} else {
		cluster.LastError = fmt.Sprint(out["lastError"])
		if len(cluster.LastError) > 240 {
			cluster.LastError = cluster.LastError[:240]
		}
		cluster.LastVersion = ""
	}
	if store != nil {
		store.Save(cluster)
	}
	return out
}

func nodeStatus(n corev1.Node) string {
	for _, c := range n.Status.Conditions {
		if c.Type == corev1.NodeReady {
			if c.Status == corev1.ConditionTrue {
				return "Ready"
			}
			return "NotReady"
		}
	}
	return "Unknown"
}

func nodeInternalIP(n corev1.Node) string {
	for _, a := range n.Status.Addresses {
		if a.Type == corev1.NodeInternalIP {
			return a.Address
		}
	}
	return ""
}

func totalRestarts(p corev1.Pod) int32 {
	var n int32
	for _, cs := range p.Status.ContainerStatuses {
		n += cs.RestartCount
	}
	return n
}



func podStartTime(p corev1.Pod) string {
	if p.Status.StartTime != nil {
		return p.Status.StartTime.Time.Format(time.RFC3339)
	}
	return ""
}

func servicePorts(s corev1.Service) []map[string]any {
	out := []map[string]any{}
	for _, p := range s.Spec.Ports {
		out = append(out, map[string]any{
			"name": p.Name, "port": p.Port, "targetPort": p.TargetPort.String(), "protocol": string(p.Protocol),
		})
	}
	return out
}

func ageOf(t metav1.Time) string {
	d := time.Since(t.Time)
	if d < time.Minute {
		return fmt.Sprintf("%d秒", int(d.Seconds()))
	}
	if d < time.Hour {
		return fmt.Sprintf("%d分钟", int(d.Minutes()))
	}
	if d < 24*time.Hour {
		return fmt.Sprintf("%d小时", int(d.Hours()))
	}
	return fmt.Sprintf("%d天", int(d.Hours()/24))
}

// HTTPClient 暴露给需要直接访问 apiserver 的场景（如 raw 请求）。
func (m *Client) HTTPClient(cluster Cluster, contextOverride string) (*http.Client, string, error) {
	cs, err := m.ClientSet(cluster, contextOverride)
	if err != nil {
		return nil, "", err
	}
	_ = cs
	return nil, "", fmt.Errorf("暂不支持")
}
