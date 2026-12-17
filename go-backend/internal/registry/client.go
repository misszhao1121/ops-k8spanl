// Package registry 实现 Docker Registry v2 客户端。
//
// 与 Node 版 registry-client.js 行为一致：
//   - Bearer 挑战认证（解析 WWW-Authenticate 的 realm/service/scope）
//   - Basic 认证回退
//   - 30x 重定向跟随（Harbor 会把 blob 下载重定向到对象存储，
//     且不把凭据带到对象存储）
//   - ping / catalog / tags / manifest / pull / push
package registry

import (
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Error 是 Registry 请求错误。
type Error struct {
	Status  int
	Message string
	Body    string
}

func (e *Error) Error() string { return e.Message }

// Conn 是一个仓库连接配置。
//
// Password 需要能读写（用于认证），但列表接口不返回它——
// 由 Store.List() 构造不含密码的副本输出。
type Conn struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	URL             string `json:"url"`
	Username        string `json:"username"`
	Password        string `json:"password"`
	Insecure        bool   `json:"insecure"`
	TLSInsecure     bool   `json:"tlsInsecure"`
	DefaultRegistry string `json:"defaultRegistry"`
	Remark          string `json:"remark"`
	CreatedAt       string `json:"createdAt"`
}

// Public 返回不含密码的视图（用于列表接口输出）。
func (c Conn) Public() map[string]any {
	return map[string]any{
		"id": c.ID, "name": c.Name, "url": c.URL, "username": c.Username,
		"insecure": c.Insecure, "tlsInsecure": c.TLSInsecure,
		"defaultRegistry": c.DefaultRegistry, "remark": c.Remark, "createdAt": c.CreatedAt,
	}
}

// Client 是 Registry v2 客户端。
type Client struct {
	conn      Conn
	base      *url.URL
	http      *http.Client
	token     string
	scope     string
	challenge string
}

// New 创建客户端（根据连接配置解析地址与协议）。
func New(c Conn) (*Client, error) {
	raw := strings.TrimRight(strings.TrimSpace(c.URL), "/")
	if raw == "" {
		return nil, fmt.Errorf("仓库地址为空")
	}
	if !strings.HasPrefix(raw, "http://") && !strings.HasPrefix(raw, "https://") {
		if c.Insecure {
			raw = "http://" + raw
		} else {
			raw = "https://" + raw
		}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("仓库地址无法解析：%w", err)
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if c.TLSInsecure {
		tr.TLSClientConfig = insecureTLS()
	}
	return &Client{
		conn: c,
		base: u,
		http: &http.Client{
			Timeout:   60 * time.Second,
			Transport: tr,
			// 重定向手动处理（需要剥离跨主机时的凭据）
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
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

// ManifestAccept 是支持的 manifest 媒体类型。
var ManifestAccept = strings.Join([]string{
	"application/vnd.docker.distribution.manifest.v2+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.oci.image.index.v1+json",
}, ", ")

// Response 是一次请求的结果。
type Response struct {
	Status  int
	Headers http.Header
	Body    any
	Text    string
	Buffer  []byte
}

// request 发起一次请求（内部处理 401 重试与 30x 跟随）。
func (c *Client) request(method, path string, opts map[string]any) (*Response, error) {
	redirect := 0
	if v, ok := opts["redirect"].(int); ok {
		redirect = v
	}
	retry := true
	if v, ok := opts["retry"].(bool); ok {
		retry = v
	}
	raw := false
	if v, ok := opts["raw"].(bool); ok {
		raw = v
	}
	authScope, _ := opts["authScope"].(string)
	headers, _ := opts["headers"].(map[string]string)
	body, _ := opts["body"].([]byte)

	res, err := c.doOnce(method, path, headers, body, raw, authScope)
	if err != nil {
		if re, ok := err.(*Error); ok && re.Status == 401 && retry {
			// Basic 挑战：直接用账号密码重试（Harbor 等私有仓库常见）
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(c.challenge)), "basic") {
				c.token = ""
				basicRes, basicErr := c.doOnceBasic(method, path, headers, body, raw)
				if basicErr == nil {
					return basicRes, nil
				}
				// Basic 也不行：尝试换 Bearer token（scope 可能更精细）
				if bre, ok := basicErr.(*Error); ok && bre.Status == 401 {
					if aerr := c.authenticate(authScope); aerr == nil {
						return c.doOnce(method, path, headers, body, raw, authScope)
					}
				}
				return nil, basicErr
			}
			// 需要特定 scope（如 registry:catalog:*）时走 Bearer 换 token 流程
			if authScope != "" {
				c.token = ""
				if aerr := c.authenticate(authScope); aerr != nil {
					return nil, aerr
				}
				return c.doOnce(method, path, headers, body, raw, authScope)
			}
			// Bearer 挑战：用 realm/service/scope 换 token 后重试
			c.token = ""
			if aerr := c.authenticate(authScope); aerr != nil {
				return nil, aerr
			}
			return c.doOnce(method, path, headers, body, raw, authScope)
		}
		return nil, err
	}
	// 30x 重定向
	if res.Status >= 300 && res.Status < 400 {
		loc := res.Headers.Get("Location")
		if loc == "" {
			return res, nil
		}
		if redirect >= 5 {
			return nil, &Error{Status: 502, Message: "重定向次数过多：" + path}
		}
		next, err := url.Parse(loc)
		if err != nil {
			return nil, &Error{Status: 502, Message: "重定向地址无效"}
		}
		if !next.IsAbs() {
			next = c.base.ResolveReference(next)
		}
		nextHeaders := map[string]string{}
		for k, v := range headers {
			nextHeaders[k] = v
		}
		// 不把凭据带到对象存储
		if next.Host != c.base.Host {
			delete(nextHeaders, "Authorization")
		}
		return c.request(method, next.RequestURI(), map[string]any{
			"headers": nextHeaders, "body": body, "raw": raw,
			"authScope": authScope, "redirect": redirect + 1, "retry": retry,
		})
	}
	return res, nil
}

func (c *Client) doOnce(method, path string, headers map[string]string, body []byte, raw bool, authScope string) (*Response, error) {
	// path 可能自带 query（如 /v2/_catalog?n=10），需与 base 正确合并。
	// 注意不能直接用 url.Parse(path)：路径里可能含 "repo:tag" 这类冒号，会被误判为 scheme。
	pathOnly, rawQuery := path, ""
	if i := strings.Index(path, "?"); i >= 0 {
		pathOnly, rawQuery = path[:i], path[i+1:]
	}
	target := *c.base
	target.Path = strings.TrimRight(c.base.Path, "/") + pathOnly
	target.RawQuery = rawQuery
	u := target.String()

	req, err := http.NewRequest(method, u, strings.NewReader(string(body)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "guanxing-ops/1.0")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	// 无 token 时不带任何凭据（匿名首探），等待 401 挑战后再走认证；
	// 直接带 Basic 会让 Harbor 等返回不带 WWW-Authenticate 头的 401，导致认证死锁。
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	// 301/302：Harbor 等会把 http 跳到 https，需跟随
	if resp.StatusCode == 301 || resp.StatusCode == 302 || resp.StatusCode == 307 || resp.StatusCode == 308 {
		loc := resp.Header.Get("Location")
		_, _ = io.Copy(io.Discard, resp.Body)
		if loc == "" {
			return nil, &Error{Status: resp.StatusCode, Message: fmt.Sprintf("%s %s → %d 缺少 Location", method, path, resp.StatusCode)}
		}
		next, perr := url.Parse(loc)
		if perr != nil {
			return nil, &Error{Status: resp.StatusCode, Message: "重定向地址无效"}
		}
		if !next.IsAbs() {
			next = c.base.ResolveReference(next)
		}
		nextHeaders := map[string]string{}
		for k, v := range headers {
			nextHeaders[k] = v
		}
		// 跨主机（典型：Harbor 把 blob 下载重定向到对象存储/MinIO）：
		// 不能把凭据带过去，且必须按完整 URL 请求——若只取 RequestURI()
		// 会重新拼回 c.base，又打回 Harbor 拿到错误页（HTML 被当成层内容）。
		if next.Host != c.base.Host {
			delete(nextHeaders, "Authorization")
			// 对象存储/CDN 可能连续多次跳转，交给 followURL 递归处理
			return c.followURL(method, next, nextHeaders, body, raw, 0)
		}
		return c.request(method, next.RequestURI(), map[string]any{
			"headers": nextHeaders, "body": body, "raw": raw,
			"authScope": authScope, "redirect": 0, "retry": false,
		})
	}

	if resp.StatusCode == 401 {
		challenge := resp.Header.Get("WWW-Authenticate")
		if challenge != "" {
			c.challenge = challenge
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil, &Error{Status: 401, Message: fmt.Sprintf("%s %s → 401 需要认证", method, path)}
	}

	buf, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		return nil, &Error{
			Status:  resp.StatusCode,
			Message: fmt.Sprintf("%s %s → %d %s", method, path, resp.StatusCode, truncate(string(buf), 300)),
			Body:    string(buf),
		}
	}
	out := &Response{Status: resp.StatusCode, Headers: resp.Header, Buffer: buf, Text: string(buf)}
	if !raw {
		if len(buf) > 0 {
			var parsed any
			if err := json.Unmarshal(buf, &parsed); err == nil {
				out.Body = parsed
			}
		}
	}
	return out, nil
}

// openBlobStream 以流方式打开一个 blob，返回可读取的 body（调用方负责 Close）。
// 用于大层下载：不把内容整体读进内存，避免 32 位进程 OOM。
// 会跟随跨主机重定向（Harbor → 对象存储），跨主机时不携带凭据。
func (c *Client) openBlobStream(repo, digest string) (io.ReadCloser, error) {
	path := "/v2/" + EncodeRepo(repo) + "/blobs/" + digest
	rc, err := c.openStreamWithAuth(path, 0)
	if err != nil {
		return nil, err
	}
	return rc, nil
}

// openStreamWithAuth 发请求并按需认证 / 跟随重定向，返回响应体流。
func (c *Client) openStreamWithAuth(path string, depth int) (io.ReadCloser, error) {
	if depth > 5 {
		return nil, &Error{Status: 502, Message: "重定向次数过多：" + path}
	}
	target := *c.base
	if i := strings.Index(path, "?"); i >= 0 {
		target.Path = strings.TrimRight(c.base.Path, "/") + path[:i]
		target.RawQuery = path[i+1:]
	} else {
		target.Path = strings.TrimRight(c.base.Path, "/") + path
	}
	req, err := http.NewRequest("GET", target.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "guanxing-ops/1.0")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode == 401 {
		challenge := resp.Header.Get("WWW-Authenticate")
		if challenge != "" {
			c.challenge = challenge
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if depth > 0 {
			return nil, &Error{Status: 401, Message: "GET " + path + " → 401 需要认证"}
		}
		c.token = ""
		if aerr := c.authenticate(""); aerr != nil {
			return nil, aerr
		}
		return c.openStreamWithAuth(path, depth+1)
	}

	// 重定向：Harbor 会把 blob 下载跳到对象存储
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		loc := resp.Header.Get("Location")
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if loc == "" {
			return nil, &Error{Status: resp.StatusCode, Message: "重定向缺少 Location：" + path}
		}
		next, perr := url.Parse(loc)
		if perr != nil {
			return nil, &Error{Status: resp.StatusCode, Message: "重定向地址无效"}
		}
		if !next.IsAbs() {
			next = c.base.ResolveReference(next)
		}
		// 跨主机：直接请求对象存储，不带任何 registry 凭据
		if next.Host != c.base.Host {
			nreq, nerr := http.NewRequest("GET", next.String(), nil)
			if nerr != nil {
				return nil, nerr
			}
			nreq.Header.Set("User-Agent", "guanxing-ops/1.0")
			nresp, nerr := c.http.Do(nreq)
			if nerr != nil {
				return nil, nerr
			}
			if nresp.StatusCode >= 300 && nresp.StatusCode < 400 {
				loc2 := nresp.Header.Get("Location")
				_, _ = io.Copy(io.Discard, nresp.Body)
				nresp.Body.Close()
				if loc2 == "" {
					return nil, &Error{Status: nresp.StatusCode, Message: "重定向缺少 Location"}
				}
				next2, perr2 := url.Parse(loc2)
				if perr2 != nil {
					return nil, &Error{Status: nresp.StatusCode, Message: "重定向地址无效"}
				}
				if !next2.IsAbs() {
					next2 = next.ResolveReference(next2)
				}
				nreq2, _ := http.NewRequest("GET", next2.String(), nil)
				nreq2.Header.Set("User-Agent", "guanxing-ops/1.0")
				nresp2, nerr2 := c.http.Do(nreq2)
				if nerr2 != nil {
					return nil, nerr2
				}
				if nresp2.StatusCode >= 400 {
					b, _ := io.ReadAll(io.LimitReader(nresp2.Body, 512))
					nresp2.Body.Close()
					return nil, &Error{Status: nresp2.StatusCode, Message: fmt.Sprintf("GET %s → %d %s", next2, nresp2.StatusCode, truncate(string(b), 300))}
				}
				return nresp2.Body, nil
			}
			if nresp.StatusCode >= 400 {
				b, _ := io.ReadAll(io.LimitReader(nresp.Body, 512))
				nresp.Body.Close()
				return nil, &Error{Status: nresp.StatusCode, Message: fmt.Sprintf("GET %s → %d %s", next, nresp.StatusCode, truncate(string(b), 300))}
			}
			return nresp.Body, nil
		}
		return c.openStreamWithAuth(next.RequestURI(), depth+1)
	}

	if resp.StatusCode >= 400 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		resp.Body.Close()
		return nil, &Error{Status: resp.StatusCode, Message: fmt.Sprintf("GET %s → %d %s", path, resp.StatusCode, truncate(string(b), 300))}
	}
	return resp.Body, nil
}

// followURL 按绝对 URL 请求并递归跟随重定向（最多 5 跳）。
// 用于跨主机跳转（Harbor → 对象存储 → CDN）；凭据不跨主机传递。
func (c *Client) followURL(method string, u *url.URL, headers map[string]string, body []byte, raw bool, depth int) (*Response, error) {
	if depth >= 5 {
		return nil, &Error{Status: 502, Message: "重定向次数过多：" + u.String()}
	}
	var rdr io.Reader
	if len(body) > 0 {
		rdr = strings.NewReader(string(body))
	}
	req, err := http.NewRequest(method, u.String(), rdr)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "guanxing-ops/1.0")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		loc := resp.Header.Get("Location")
		_, _ = io.Copy(io.Discard, resp.Body)
		if loc == "" {
			return nil, &Error{Status: resp.StatusCode, Message: fmt.Sprintf("%s → %d 缺少 Location", u, resp.StatusCode)}
		}
		next, perr := url.Parse(loc)
		if perr != nil {
			return nil, &Error{Status: resp.StatusCode, Message: "重定向地址无效"}
		}
		if !next.IsAbs() {
			next = u.ResolveReference(next)
		}
		h := map[string]string{}
		for k, v := range headers {
			h[k] = v
		}
		if next.Host != u.Host {
			delete(h, "Authorization")
		}
		return c.followURL(method, next, h, body, raw, depth+1)
	}

	buf, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		return nil, &Error{
			Status:  resp.StatusCode,
			Message: fmt.Sprintf("%s → %d %s", u, resp.StatusCode, truncate(string(buf), 300)),
			Body:    string(buf),
		}
	}
	out := &Response{Status: resp.StatusCode, Headers: resp.Header, Buffer: buf, Text: string(buf)}
	if !raw && len(buf) > 0 {
		var parsed any
		if err := json.Unmarshal(buf, &parsed); err == nil {
			out.Body = parsed
		}
	}
	return out, nil
}

// doOnceBasic 用 Basic 凭据重试一次（用于 Basic 挑战的仓库）。
func (c *Client) doOnceBasic(method, path string, headers map[string]string, body []byte, raw bool) (*Response, error) {
	if c.conn.Username == "" {
		return nil, &Error{Status: 401, Message: "仓库需要认证但未配置用户名"}
	}
	pathOnly, rawQuery := path, ""
	if i := strings.Index(path, "?"); i >= 0 {
		pathOnly, rawQuery = path[:i], path[i+1:]
	}
	target := *c.base
	target.Path = strings.TrimRight(c.base.Path, "/") + pathOnly
	target.RawQuery = rawQuery

	req, err := http.NewRequest(method, target.String(), strings.NewReader(string(body)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "guanxing-ops/1.0")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(c.conn.Username+":"+c.conn.Password)))
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	// 301/302：跟随跳转（Harbor http→https）
	if resp.StatusCode == 301 || resp.StatusCode == 302 || resp.StatusCode == 307 || resp.StatusCode == 308 {
		loc := resp.Header.Get("Location")
		_, _ = io.Copy(io.Discard, resp.Body)
		if loc != "" {
			if next, perr := url.Parse(loc); perr == nil {
				if !next.IsAbs() {
					next = c.base.ResolveReference(next)
				}
				return c.doOnceBasic(method, next.RequestURI(), headers, body, raw)
			}
		}
	}
	buf, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		// Basic 认证仍失败：记录挑战，交由上层决定是否换 Bearer token
		if resp.StatusCode == 401 {
			if challenge := resp.Header.Get("WWW-Authenticate"); challenge != "" {
				c.challenge = challenge
			}
		}
		return nil, &Error{
			Status:  resp.StatusCode,
			Message: fmt.Sprintf("%s %s → %d %s", method, path, resp.StatusCode, truncate(string(buf), 300)),
		}
	}
	out := &Response{Status: resp.StatusCode, Headers: resp.Header, Buffer: buf, Text: string(buf)}
	if !raw && len(buf) > 0 {
		var parsed any
		if err := json.Unmarshal(buf, &parsed); err == nil {
			out.Body = parsed
		}
	}
	return out, nil
}

// authenticate 用挑战换取 Bearer token。
func (c *Client) authenticate(scope string) error {
	if c.challenge == "" {
		return &Error{Status: 401, Message: "缺少 WWW-Authenticate 挑战"}
	}
	realm, service, chScope := parseChallenge(c.challenge)
	if realm == "" {
		return &Error{Status: 401, Message: "挑战中缺少 realm"}
	}
	if scope != "" {
		chScope = scope
	}
	// Harbor 对 /v2/ 返回 Basic realm="harbor"，但换 token 的服务地址是
	// /service/token——Basic realm 里没有路径时按 Harbor 约定补全。
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(c.challenge)), "basic") && !strings.Contains(realm, "/") {
		realm = strings.TrimRight(c.base.Scheme+"://"+c.base.Host, "/") + "/service/token"
	}
	q := url.Values{}
	if service != "" {
		q.Set("service", service)
	}
	if chScope != "" {
		q.Set("scope", chScope)
	}
	u, err := url.Parse(realm)
	if err != nil {
		return &Error{Status: 401, Message: "realm 地址无效"}
	}
	if len(q) > 0 {
		u.RawQuery = q.Encode()
	}

	req, err := http.NewRequest(http.MethodGet, u.String(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "guanxing-ops/1.0")
	if c.conn.Username != "" {
		req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(c.conn.Username+":"+c.conn.Password)))
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	buf, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return &Error{Status: resp.StatusCode, Message: fmt.Sprintf("获取 token 失败：%d %s", resp.StatusCode, truncate(string(buf), 200))}
	}
	var doc struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	_ = json.Unmarshal(buf, &doc)
	token := doc.Token
	if token == "" {
		token = doc.AccessToken
	}
	if token == "" {
		return &Error{Status: 401, Message: "认证响应中没有 token"}
	}
	c.token = token
	c.scope = chScope
	return nil
}

// parseChallenge 解析 WWW-Authenticate 头。
func parseChallenge(h string) (realm, service, scope string) {
	h = strings.TrimSpace(h)
	if i := strings.Index(h, " "); i >= 0 {
		h = h[i+1:]
	}
	for _, part := range splitOutsideQuotes(h) {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		kv := strings.SplitN(part, "=", 2)
		if len(kv) != 2 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(kv[0]))
		val := strings.Trim(strings.TrimSpace(kv[1]), `"`)
		switch key {
		case "realm":
			realm = val
		case "service":
			service = val
		case "scope":
			scope = val
		}
	}
	return
}

// splitOutsideQuotes 按逗号切分（忽略引号内的逗号）。
func splitOutsideQuotes(s string) []string {
	out := []string{}
	depth := false
	cur := strings.Builder{}
	for _, r := range s {
		switch r {
		case '"':
			depth = !depth
			cur.WriteRune(r)
		case ',':
			if !depth {
				out = append(out, cur.String())
				cur.Reset()
				continue
			}
			cur.WriteRune(r)
		default:
			cur.WriteRune(r)
		}
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

// Ping 测试连通性。
func (c *Client) Ping() (map[string]any, error) {
	res, err := c.request(http.MethodGet, "/v2/", map[string]any{})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"ok": true, "status": res.Status,
		"headers": headersToMap(res.Headers),
	}, nil
}

// Catalog 列出镜像仓库名。
func (c *Client) Catalog(n int, last string) (map[string]any, error) {
	q := url.Values{}
	if n > 0 {
		q.Set("n", fmt.Sprint(n))
	}
	if last != "" {
		q.Set("last", last)
	}
	path := "/v2/_catalog"
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	res, err := c.request(http.MethodGet, path, map[string]any{})
	if err != nil {
		return nil, err
	}
	repos := []string{}
	if m, ok := res.Body.(map[string]any); ok {
		if arr, ok := m["repositories"].([]any); ok {
			for _, r := range arr {
				repos = append(repos, fmt.Sprint(r))
			}
		}
	}
	return map[string]any{"repositories": repos}, nil
}

// Tags 列出镜像标签。
func (c *Client) Tags(repo string, n int, last string) (map[string]any, error) {
	q := url.Values{}
	if n > 0 {
		q.Set("n", fmt.Sprint(n))
	}
	if last != "" {
		q.Set("last", last)
	}
	path := "/v2/" + EncodeRepo(repo) + "/tags/list"
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	res, err := c.request(http.MethodGet, path, map[string]any{})
	if err != nil {
		return nil, err
	}
	tags := []string{}
	if m, ok := res.Body.(map[string]any); ok {
		if arr, ok := m["tags"].([]any); ok {
			for _, t := range arr {
				tags = append(tags, fmt.Sprint(t))
			}
		}
	}
	return map[string]any{"name": repo, "tags": tags}, nil
}

// Manifest 读取镜像 manifest。
func (c *Client) Manifest(repo, reference string) (map[string]any, error) {
	path := "/v2/" + EncodeRepo(repo) + "/manifests/" + reference
	res, err := c.request(http.MethodGet, path, map[string]any{
		"headers": map[string]string{"Accept": ManifestAccept},
		"raw":     true,
	})
	if err != nil {
		return nil, err
	}
	digest := DigestOf(res.Buffer)
	// 解析 manifest 内容，供前端「镜像详情」面板直接使用。
	// 前端（public/registry.js）读顶层 isList / layers / platforms / raw，
	// 与 Node 版 registry-api.js 的 GET /manifest 输出保持一致。
	var mf struct {
		SchemaVersion int    `json:"schemaVersion"`
		MediaType     string `json:"mediaType"`
		Config        *struct {
			MediaType string `json:"mediaType"`
			Digest    string `json:"digest"`
			Size      int64  `json:"size"`
		} `json:"config"`
		Layers []struct {
			MediaType string `json:"mediaType"`
			Digest    string `json:"digest"`
			Size      int64  `json:"size"`
		} `json:"layers"`
		Manifests []struct {
			MediaType string `json:"mediaType"`
			Digest    string `json:"digest"`
			Size      int64  `json:"size"`
			Platform  *struct {
				OS           string `json:"os"`
				Architecture string `json:"architecture"`
				Variant      string `json:"variant"`
			} `json:"platform"`
			Annotations map[string]string `json:"annotations"`
		} `json:"manifests"`
	}
	_ = json.Unmarshal(res.Buffer, &mf)

	// 多架构判定：有 manifests 数组即 manifest list / OCI index
	isList := len(mf.Manifests) > 0
	layers := make([]map[string]any, 0, len(mf.Layers))
	platforms := make([]map[string]any, 0, len(mf.Manifests))
	if isList {
		for _, l := range mf.Manifests {
			// 跳过 attestation 条目（前端不该展示为可选平台）
			if l.Annotations != nil && l.Annotations["vnd.docker.reference.type"] == "attestation-manifest" {
				continue
			}
			osName, arch, variant := "unknown", "unknown", ""
			if l.Platform != nil {
				if l.Platform.OS != "" {
					osName = l.Platform.OS
				}
				if l.Platform.Architecture != "" {
					arch = l.Platform.Architecture
				}
				variant = l.Platform.Variant
			}
			platStr := osName + "/" + arch
			if variant != "" {
				platStr += "/" + variant
			}
			layers = append(layers, map[string]any{
				"digest": l.Digest, "size": l.Size, "mediaType": l.MediaType, "platform": platStr,
			})
			platforms = append(platforms, map[string]any{
				"digest": l.Digest, "platform": platStr,
				"os": osName, "arch": arch, "variant": variant,
			})
		}
	} else {
		for _, l := range mf.Layers {
			layers = append(layers, map[string]any{
				"digest": l.Digest, "size": l.Size, "mediaType": l.MediaType, "platform": "",
			})
		}
	}

	return map[string]any{
		"repo": repo, "reference": reference, "digest": digest,
		"mediaType": res.Headers.Get("Content-Type"),
		"size":      len(res.Buffer),
		"manifest":  json.RawMessage(res.Buffer),
		"isList":    isList,
		"layers":    layers,
		"platforms": platforms,
		"raw":       json.RawMessage(res.Buffer),
		"headers":   headersToMap(res.Headers),
	}, nil
}

// Pull 拉取镜像层（返回 blob 内容与摘要）。
func (c *Client) Pull(repo, reference string) (map[string]any, error) {
	path := "/v2/" + EncodeRepo(repo) + "/blobs/" + reference
	res, err := c.request(http.MethodGet, path, map[string]any{"raw": true})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"repo": repo, "reference": reference,
		"digest": DigestOf(res.Buffer), "size": len(res.Buffer),
	}, nil
}

// PutManifest 上传镜像 manifest（tag 或 digest 引用）。
func (c *Client) PutManifest(repo, reference string, manifest []byte, mediaType string) (map[string]any, error) {
	path := "/v2/" + EncodeRepo(repo) + "/manifests/" + reference
	headers := map[string]string{
		"Content-Type": mediaType,
		"Accept":       ManifestAccept,
	}
	res, err := c.request(http.MethodPut, path, map[string]any{"headers": headers, "body": manifest, "raw": true})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"ok": true, "repo": repo, "reference": reference,
		"digest": DigestOf(manifest), "size": len(manifest),
		"status": res.Status,
	}, nil
}

// Push 上传镜像层。
func (c *Client) Push(repo, reference string, content []byte) (map[string]any, error) {
	// 1) 查是否存在（HEAD）
	headPath := "/v2/" + EncodeRepo(repo) + "/blobs/" + reference
	exists := false
	if _, err := c.request(http.MethodHead, headPath, map[string]any{"raw": true}); err == nil {
		exists = true
	}
	if !exists {
		// 2) 初始化上传
		postPath := "/v2/" + EncodeRepo(repo) + "/blobs/uploads/"
		res, err := c.request(http.MethodPost, postPath, map[string]any{"raw": true})
		if err != nil {
			return nil, err
		}
		loc := res.Headers.Get("Location")
		if loc == "" {
			return nil, &Error{Status: 502, Message: "上传初始化未返回 Location"}
		}
		uploadURL := c.base.ResolveReference(&url.URL{Path: loc}).String()
		if !strings.Contains(uploadURL, "?") {
			uploadURL += "?digest=" + url.QueryEscape(DigestOf(content))
		} else {
			uploadURL += "&digest=" + url.QueryEscape(DigestOf(content))
		}
		req, err := http.NewRequest(http.MethodPut, uploadURL, strings.NewReader(string(content)))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		// 与 doOnce 保持一致：只带 Bearer token，无 token 即匿名（避免 Basic 触发无挑战 401 死锁）
		if c.token != "" {
			req.Header.Set("Authorization", "Bearer "+c.token)
		}
		resp, err := c.http.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 400 {
			b, _ := io.ReadAll(resp.Body)
			return nil, &Error{Status: resp.StatusCode, Message: fmt.Sprintf("上传失败：%d %s", resp.StatusCode, truncate(string(b), 200))}
		}
	}
	return map[string]any{"ok": true, "repo": repo, "reference": reference, "digest": DigestOf(content), "size": len(content)}, nil
}

// HarborSearch 用 Harbor 的 /api/v2.0/search 做关键字搜索。
//
// 需要 registry:catalog:* 权限（Bearer token），响应体字段是 repository 数组。
func (c *Client) HarborSearch(q string, limit int) ([]map[string]any, error) {
	qv := url.Values{}
	qv.Set("q", q)
	qv.Set("page", "1")
	qv.Set("page_size", fmt.Sprint(limit))
	qv.Set("with_tag", "true")
	res, err := c.request(http.MethodGet, "/api/v2.0/search?"+qv.Encode(), map[string]any{
		"headers":   map[string]string{"Accept": "application/json"},
		"authScope": "registry:catalog:*",
	})
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	m, ok := res.Body.(map[string]any)
	if !ok {
		return out, nil
	}
	// Harbor v2 返回 repository 数组（部分版本用 repositories）
	arr, _ := m["repository"].([]any)
	if len(arr) == 0 {
		arr, _ = m["repositories"].([]any)
	}
	for _, item := range arr {
		rm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := str(rm["repository_name"])
		if name == "" {
			name = str(rm["name"])
		}
		if name == "" {
			continue
		}
		tags := []string{}
		if ta, ok := rm["tags"].([]any); ok {
			for _, t := range ta {
				switch tv := t.(type) {
				case string:
					tags = append(tags, tv)
				case map[string]any:
					tags = append(tags, str(tv["name"]))
				}
			}
		}
		out = append(out, map[string]any{
			"name": name, "project": str(rm["project_name"]),
			"tags": tags, "pullCount": rm["pull_count"],
			"artifactCount": rm["artifact_count"], "from": "search",
		})
	}
	return out, nil
}

// EncodeRepo 编码仓库路径（斜杠保留）。
func EncodeRepo(repo string) string {
	parts := strings.Split(strings.Trim(repo, "/"), "/")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		out = append(out, url.PathEscape(p))
	}
	return strings.Join(out, "/")
}

// DigestOf 计算内容的 sha256 摘要（Docker v2 格式）。
func DigestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// insecureTLS 返回跳过证书校验的 TLS 配置（用于自签名仓库）。
func insecureTLS() *tls.Config {
	return &tls.Config{InsecureSkipVerify: true}
}

// ParseImageRef 解析镜像引用（registry/repo:tag）。
func ParseImageRef(ref string) (registry, repo, tag string) {
	s := strings.TrimSpace(ref)
	tag = "latest"
	if i := strings.LastIndex(s, ":"); i > 0 && !strings.Contains(s[i:], "/") {
		tag = s[i+1:]
		s = s[:i]
	}
	parts := strings.SplitN(s, "/", 2)
	if len(parts) == 2 && (strings.Contains(parts[0], ".") || strings.Contains(parts[0], ":")) {
		return parts[0], parts[1], tag
	}
	return "", s, tag
}

func headersToMap(h http.Header) map[string]string {
	out := map[string]string{}
	for k := range h {
		out[k] = h.Get(k)
	}
	return out
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
