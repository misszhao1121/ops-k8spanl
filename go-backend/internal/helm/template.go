package helm

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"
)

// RenderTemplate 渲染 Helm 模板（简易实现，与 Node 版 renderTemplate 一致）。
//
// 支持：
//   - {{ .Chart.Name }} / {{ .Chart.Version }} / {{ .Chart.AppVersion }} / {{ .Chart.Namespace }}
//   - {{ .Values.a.b }}，可带 | quote 或 | default 'xxx' 过滤器
//   - 其余 {{ ... }} 指令保守清除（不支持的语法会被移除）
func RenderTemplate(text string, values map[string]any, builtins map[string]any) string {
	out := text

	// 1) 内置变量 .Chart.X
	for k, v := range builtins {
		re := regexp.MustCompile(`\{\{\s*\.Chart\.` + regexp.QuoteMeta(k) + `\s*\}\}`)
		out = re.ReplaceAllString(out, fmt.Sprint(v))
	}

	// 2) values 变量 {{ .Values.a.b }} 或 {{ .Values.a.b | quote }}
	valRe := regexp.MustCompile(`\{\{\s*\.Values\.([\w.]+)\s*(\|\s*[a-z]+\s*)?\}\}`)
	out = valRe.ReplaceAllStringFunc(out, func(m string) string {
		sub := valRe.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		path := sub[1]
		pipe := ""
		if len(sub) >= 3 {
			pipe = sub[2]
		}
		var cur any = values
		for _, p := range strings.Split(path, ".") {
			if m2, ok := cur.(map[string]any); ok {
				cur = m2[p]
			} else {
				cur = nil
				break
			}
		}
		if cur == nil {
			cur = ""
		}
		if strings.Contains(pipe, "quote") {
			b, _ := json.Marshal(fmt.Sprint(cur))
			return string(b)
		}
		if strings.Contains(pipe, "default") {
			// default 'xxx'
			if m2 := regexp.MustCompile(`default\s+'([^']*)'`).FindStringSubmatch(pipe); len(m2) > 1 {
				if fmt.Sprint(cur) == "" {
					return m2[1]
				}
			}
		}
		return fmt.Sprint(cur)
	})

	// 3) 清除无法解析的 {{ ... }} 指令
	stripRe := regexp.MustCompile(`(?s)\{\{.*?\}\}`)
	out = stripRe.ReplaceAllString(out, "")
	return out
}

// MergeValues 合并 base 与 override（与 Node 版 mergeValues 一致）。
func MergeValues(base, override map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range base {
		out[k] = v
	}
	for k, v := range override {
		vm, ok := v.(map[string]any)
		if !ok || vm == nil {
			out[k] = v
			continue
		}
		if bm, ok := out[k].(map[string]any); ok {
			out[k] = MergeValues(bm, vm)
		} else {
			out[k] = vm
		}
	}
	return out
}

// ParseValuesYaml 解析 values.yaml 文本。
func ParseValuesYaml(text string) map[string]any {
	var out map[string]any
	if err := yaml.Unmarshal([]byte(text), &out); err != nil {
		return map[string]any{}
	}
	if out == nil {
		return map[string]any{}
	}
	return out
}
