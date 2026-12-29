// Package httpapi 提供 HTTP 路由、响应助手与中间件。
package httpapi

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// Ctx 是请求上下文（携带当前会话与用户信息）。
type Ctx struct {
	Writer  http.ResponseWriter
	Request *http.Request
	Params  map[string]string
	User    *User
	Session string
	// Perm 是当前接口要求的权限点（空表示仅需登录）。
	Perm string
}

// User 表示登录用户。
type User struct {
	ID          string   `json:"id"`
	Username    string   `json:"username"`
	DisplayName string   `json:"displayName"`
	Roles       []string `json:"roles"`
	Builtin     bool     `json:"builtin"`
}

// Handler 是业务处理函数。
type Handler func(c *Ctx) (any, error)

// Middleware 包装处理函数。
type Middleware func(Handler) Handler

// Router 是极简路由：按「方法 + 路径模式」匹配，模式支持 :param 占位。
//
// 中间件按注册顺序生效：Use() 之后注册的路由才会套上该中间件，
// 因此公开接口（登录/健康检查）必须先于 Use 注册。
type Router struct {
	routes []route
	mw     []Middleware
}

type route struct {
	method  string
	parts   []string
	handler Handler
	mw      []Middleware
	// perm 该接口所需的权限点（空表示只要求登录）。
	// 由 Perm() 注册时填写，最终在鉴权中间件中校验。
	perm string
}

// NewRouter 创建路由。
func NewRouter() *Router { return &Router{} }

// Use 注册中间件，仅作用于之后注册的路由。
func (r *Router) Use(mw ...Middleware) { r.mw = append(r.mw, mw...) }

// Handle 注册路由。path 形如 /api/servers/:id
func (r *Router) Handle(method, path string, h Handler) {
	r.routes = append(r.routes, route{
		method:  strings.ToUpper(method),
		parts:   splitPath(path),
		handler: h,
		mw:      append([]Middleware(nil), r.mw...),
	})
}

// GET/POST/PATCH/PUT/DELETE 是快捷注册方法。
func (r *Router) GET(path string, h Handler)    { r.Handle(http.MethodGet, path, h) }
func (r *Router) POST(path string, h Handler)   { r.Handle(http.MethodPost, path, h) }
func (r *Router) PATCH(path string, h Handler)  { r.Handle(http.MethodPatch, path, h) }
func (r *Router) PUT(path string, h Handler)    { r.Handle(http.MethodPut, path, h) }
func (r *Router) DELETE(path string, h Handler) { r.Handle(http.MethodDelete, path, h) }

// Perm 注册一个需要指定权限点的接口。
//
// 用法：r.Perm("platform:servers-write").POST("/api/servers", handler)
// 权限点在鉴权阶段校验，用户缺少权限时返回 403。
func (r *Router) Perm(permission string) *PermRouter {
	return &PermRouter{r: r, perm: permission}
}

// PermRouter 是带权限点的路由注册器。
type PermRouter struct {
	r    *Router
	perm string
}

// GET/POST/PATCH/PUT/DELETE 注册带权限点的接口。
func (p *PermRouter) GET(path string, h Handler)   { p.r.handlePerm(http.MethodGet, path, p.perm, h) }
func (p *PermRouter) POST(path string, h Handler)  { p.r.handlePerm(http.MethodPost, path, p.perm, h) }
func (p *PermRouter) PATCH(path string, h Handler) { p.r.handlePerm(http.MethodPatch, path, p.perm, h) }
func (p *PermRouter) PUT(path string, h Handler)   { p.r.handlePerm(http.MethodPut, path, p.perm, h) }
func (p *PermRouter) DELETE(path string, h Handler) {
	p.r.handlePerm(http.MethodDelete, path, p.perm, h)
}

func (r *Router) handlePerm(method, path, perm string, h Handler) {
	r.routes = append(r.routes, route{
		method:  strings.ToUpper(method),
		parts:   splitPath(path),
		handler: h,
		mw:      append([]Middleware(nil), r.mw...),
		perm:    perm,
	})
}

func splitPath(p string) []string {
	p = strings.Trim(p, "/")
	if p == "" {
		return []string{}
	}
	return strings.Split(p, "/")
}

// match 判断路由是否匹配，并提取路径参数。
func (rt route) match(method string, parts []string) (map[string]string, bool) {
	if rt.method != method || len(rt.parts) != len(parts) {
		return nil, false
	}
	params := map[string]string{}
	for i, seg := range rt.parts {
		if strings.HasPrefix(seg, ":") {
			params[seg[1:]] = parts[i]
			continue
		}
		if seg != parts[i] {
			return nil, false
		}
	}
	return params, true
}

// ServeHTTP 实现 http.Handler。
func (r *Router) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	parts := splitPath(req.URL.Path)
	for _, rt := range r.routes {
		params, ok := rt.match(req.Method, parts)
		if !ok {
			continue
		}
		h := rt.handler
		for i := len(rt.mw) - 1; i >= 0; i-- {
			h = rt.mw[i](h)
		}
		c := &Ctx{Writer: w, Request: req, Params: params}
		c.Perm = rt.perm
		out, err := h(c)
		if err != nil {
			Fail(w, errStatus(err), err.Error())
			return
		}
		if out == nil {
			return // 处理器已自行应答（如 SSE）
		}
		Send(w, http.StatusOK, out)
		return
	}
	Fail(w, http.StatusNotFound, "接口不存在")
}

// HTTPError 是带状态码的业务错误。
type HTTPError struct {
	Code int
	Msg  string
}

func (e *HTTPError) Error() string { return e.Msg }

// Errf 构造带状态码的错误。
func Errf(code int, msg string) *HTTPError { return &HTTPError{Code: code, Msg: msg} }

func errStatus(err error) int {
	if he, ok := err.(*HTTPError); ok {
		return he.Code
	}
	return http.StatusBadRequest
}

// Send 输出 JSON 响应。
func Send(w http.ResponseWriter, status int, data any) {
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if data == nil {
		return
	}
	b, err := json.Marshal(data)
	if err != nil {
		b = []byte(`{"error":"响应序列化失败"}`)
	}
	_, _ = w.Write(b)
}

// Fail 输出错误响应。
func Fail(w http.ResponseWriter, code int, msg string) {
	Send(w, code, map[string]any{"error": msg})
}

// ReadJSON 读取请求体 JSON。
func ReadJSON(req *http.Request) (map[string]any, error) {
	if req.Body == nil {
		return map[string]any{}, nil
	}
	var raw map[string]any
	dec := json.NewDecoder(req.Body)
	if err := dec.Decode(&raw); err != nil {
		if err == io.EOF {
			return map[string]any{}, nil
		}
		return nil, fmt.Errorf("JSON 格式错误: %w", err)
	}
	if raw == nil {
		raw = map[string]any{}
	}
	return raw, nil
}

// Cookie 读取请求 Cookie。
func Cookie(req *http.Request, name string) string {
	ck, err := req.Cookie(name)
	if err != nil {
		return ""
	}
	return ck.Value
}
