package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/guanxing/ops/internal/httpapi"
)

// 类型别名，简化路由注册代码。
type (
	httpapiRouter = httpapi.Router
	ctxT          = httpapi.Ctx
)

// jsonUnmarshal 解析 JSON 字节。
func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }

// readJSON 读取请求体 JSON。
func readJSON(req *http.Request) (map[string]any, error) {
	return httpapi.ReadJSON(req)
}

// trim 清洗字符串并限制长度（与 Node 版 clean() 语义一致）。
func trim(v any, max int) string {
	s := ""
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		s = t
	case float64:
		s = strconv.FormatFloat(t, 'f', -1, 64)
	case bool:
		s = strconv.FormatBool(t)
	default:
		s = fmt.Sprint(t)
	}
	s = strings.TrimSpace(s)
	if max > 0 {
		r := []rune(s)
		if len(r) > max {
			s = string(r[:max])
		}
	}
	return s
}

// splitAny 按多个分隔符切分字符串。
func splitAny(s string, seps string) []string {
	return strings.FieldsFunc(s, func(r rune) bool {
		return strings.ContainsRune(seps, r)
	})
}

// parseFloat 安全解析浮点。
func parseFloat(s string) float64 {
	f, _ := strconv.ParseFloat(strings.TrimSpace(s), 64)
	return f
}

// boundFloat 限制数值范围（与 Node 版 bounded() 语义一致）。
func boundFloat(v any, min, max, def float64) float64 {
	f, ok := toFloat(v)
	if !ok {
		return def
	}
	if f < min {
		return min
	}
	if f > max {
		return max
	}
	return f
}

func toFloat(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		return t, true
	case int:
		return float64(t), true
	case int64:
		return float64(t), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
		return f, err == nil
	default:
		return 0, false
	}
}

// boolOf 宽松解析布尔值。
func boolOf(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case float64:
		return t != 0
	case int:
		return t != 0
	case int64:
		return t != 0
	case string:
		s := strings.ToLower(strings.TrimSpace(t))
		return s == "true" || s == "1" || s == "yes"
	default:
		return false
	}
}

// intOf 转整型。
func intOf(v any) int {
	f, ok := toFloat(v)
	if !ok {
		return 0
	}
	return int(f)
}

// 错误构造辅助。
func badRequest(msg string) error           { return httpapi.Errf(400, msg) }
func notFound(msg string) error             { return httpapi.Errf(404, msg) }
func httpapiErr(code int, msg string) error { return httpapi.Errf(code, msg) }
